/*
 * popup.js — UI + orchestration for the one-click download.
 *
 * Flow:
 *   1. Fetch the resume list (extension-context fetch; falls back to the open
 *      resume.io tab when cookies aren't attached via the extension context).
 *   2. Get the first resume + its renderingToken.
 *   3. Fetch page metadata → render server starts preparing images.
 *   4. Download each page image (retry if placeholder).
 *   5. Run Tesseract.js OCR on each image to generate a native OCR PDF page.
 *   6. Merge the OCR PDF pages and re-apply resume links.
 *   7. Save via background worker → chrome.downloads.
 *
 * OCR is non-fatal: if Tesseract fails (e.g. CDN unreachable), we fall back
 * to an image-only PDF and show a notice — the user always gets a file.
 */

"use strict";

const RIO = window.RIO;

// Warm-up pause between meta fetch and first image request.
const RENDER_WARM_UP_MS = 1000;

// Language data fetched from CDN via XHR (binary, not a script — not restricted
// by script-src CSP). Cached in IndexedDB after first run.
const TESSERACT_LANG_PATH = "https://tessdata.projectnaptha.com/4.0.0/";
const OCR_DPI = 300;

const els = {
  btn:      document.getElementById("downloadBtn"),
  btnLabel: document.querySelector(".btn-label"),
  status:   document.getElementById("status"),
};

function setStatus(text, state /* "working" | "done" | "error" | "" */) {
  els.status.textContent = text || "";
  els.status.classList.remove("is-working", "is-done", "is-error");
  if (state) els.status.classList.add("is-" + state);
}

function setBusy(busy, label) {
  els.btn.disabled = busy;
  els.btn.classList.toggle("is-busy", busy);
  els.btnLabel.textContent = label || (busy ? "Working…" : "Download PDF");
}

els.btn.addEventListener("click", run);

async function run() {
  setBusy(true, "Working…");
  setStatus("Connecting to resume.io…", "working");
  try {
    // 1. Resume list -> first resume.
    const json   = await getResumeList();
    const resume = RIO.pickFirstResume(json);

    // 2. Page metadata.
    setStatus(`Found "${resume.name}". Loading resume layout…`, "working");
    const { prefixedToken, meta } = await RIO.resolveMeta(resume.token);
    const total = meta.pages.length;

    // 3. Brief warm-up: size=2000 is served immediately, but a short pause
    //    lets any transient cold-start finish before the first image request.
    setStatus(`Resume has ${total} page${total > 1 ? "s" : ""}. Downloading…`, "working");
    await new Promise((r) => setTimeout(r, RENDER_WARM_UP_MS));

    // 4. Page images.
    const cache = RIO.cacheBuster();
    const imageResults = [];
    for (let i = 0; i < total; i++) {
      setStatus(`Downloading page ${i + 1} of ${total}…`, "working");
      const result = await RIO.fetchPageImage(
        prefixedToken, i + 1, cache,
        (attempt, max) => setStatus(
          `Page ${i + 1} of ${total}: render not ready (retry ${attempt}/${max})…`,
          "working"
        )
      );
      imageResults.push(result);
    }

    // 5. OCR — makes the PDF text-selectable and CTRL+F searchable.
    //    Mirrors the Tesseract OCR step in the Python pdfgenerator.py.
    //    Non-fatal: image-only PDF is produced on failure.
    let ocrPdfPages = null;
    try {
      ocrPdfPages = await runOcr(imageResults, total, setStatus);
    } catch (ocrErr) {
      console.warn("[OCR] Failed — producing image-only PDF:", ocrErr);
      setStatus(
        `Note: OCR skipped (${ocrErr && ocrErr.message || ocrErr}). PDF will be image-only.`,
        "working"
      );
      await new Promise((r) => setTimeout(r, 1500)); // let user read the notice
    }

    // 6. Assemble + save.
    setStatus("Assembling PDF…", "working");
    const blob     = await RIO.buildPdfBlob(meta, imageResults, ocrPdfPages);
    const filename = RIO.sanitizeFilename(resume.name);
    await downloadBlob(blob, filename);

    setStatus(
      ocrPdfPages
        ? "Download Complete — text is selectable"
        : "Download Complete (image-only, no text layer)",
      "done"
    );
    setBusy(false, "Download PDF");
  } catch (err) {
    console.error("[Resume.io PDF Downloader]", err, err && err.detail);
    const message =
      err && err.name === "AppError"
        ? err.message
        : "Unexpected error: " + String((err && err.message) || err);
    setStatus(message, "error");
    setBusy(false, "Try Again");
  }
}

/* --------------------------------------------------------------------- */
/* OCR                                                                   */
/* --------------------------------------------------------------------- */

/**
 * Run Tesseract.js on every page image and return one OCR-PDF byte array per page.
 * This mirrors the Python reference more closely than rebuilding a text layer
 * ourselves from word boxes.
 *
 * ### How the MV3 worker problem is solved
 *
 * Tesseract.js v5 creates its web worker like this:
 *   blob = new Blob([`importScripts("${workerPath}")`])
 *   new Worker(URL.createObjectURL(blob))
 *
 * Two MV3 restrictions collide here:
 *   (A) blob-URL workers cannot `importScripts` from chrome-extension:// URLs.
 *   (B) `script-src 'self'` blocks importScripts from any https:// CDN URL too.
 *
 * Fix — three parts:
 *   1. Monkey-patch `window.Worker` so Tesseract's blob URL is replaced with
 *      the actual chrome-extension:// URL for the worker script. The worker
 *      then runs from chrome-extension:// origin where 'self' = same extension.
 *   2. Bundle `tesseract-core-simd-lstm.wasm.js` + its companion `.wasm` binary
 *      locally in vendor/. The worker calls importScripts(corePath + 'wasm.js')
 *      which now resolves to a chrome-extension:// URL — allowed by 'self'.
 *   3. Language data (.traineddata) is fetched by Tesseract via XHR/fetch
 *      (binary data, not a script), so script-src does NOT apply. It can
 *      still come from CDN and is cached in IndexedDB after the first run.
 */
async function runOcr(imageResults, total, onStatus) {
  if (typeof Tesseract === "undefined") {
    throw new Error("Tesseract.js not loaded");
  }

  onStatus("Preparing OCR engine…", "working");

  // corePath points to our bundled vendor/ directory.
  // The worker will importScripts(corePath + 'tesseract-core-simd-lstm.wasm.js')
  // which resolves to chrome-extension://.../vendor/ — allowed by 'self'.
  const localCorePath = chrome.runtime.getURL("vendor/");
  const workerUrl     = chrome.runtime.getURL("vendor/tesseract.worker.min.js");

  // Temporarily replace the Worker constructor.
  // When Tesseract.js calls new Worker(blobUrl), we intercept and substitute
  // the actual chrome-extension:// worker URL so importScripts runs from the
  // correct origin and can access bundled extension resources.
  const _Worker = window.Worker;
  window.Worker = function PatchedWorker(src, opts) {
    if (typeof src === "string" && src.startsWith("blob:")) {
      URL.revokeObjectURL(src); // discard Tesseract's blob — unused
      return new _Worker(workerUrl, opts);
    }
    return new _Worker(src, opts);
  };
  window.Worker.prototype = _Worker.prototype;

  let worker;
  try {
    onStatus("Loading OCR engine…", "working");
    worker = await Tesseract.createWorker("eng", Tesseract.OEM.LSTM_ONLY, {
      corePath: localCorePath,       // bundled locally — no CDN script load
      langPath: TESSERACT_LANG_PATH, // binary data via XHR, not a script
      logger: (m) => {
        if (m.status === "loading tesseract core") {
          onStatus("Loading OCR engine…", "working");
        } else if (m.status === "loading language traineddata") {
          onStatus("Loading language data (~5 MB, cached after first run)…", "working");
        }
      },
    });

    // Match the Python reference more closely: pytesseract passes `--dpi 300`
    // when generating OCR PDFs. This helps Tesseract size the hidden text layer
    // consistently, which directly affects word-boundary selection in viewers.
    await worker.setParameters({
      user_defined_dpi: String(OCR_DPI),
    });
  } finally {
    window.Worker = _Worker; // always restore, even if createWorker throws
  }

  const ocrPdfPages = [];
  try {
    for (let i = 0; i < imageResults.length; i++) {
      onStatus(`OCR: reading text on page ${i + 1} of ${total}…`, "working");
      const { data } = await worker.recognize(
        imageResults[i].dataUrl,
        {},
        { pdf: true, text: true }
      );
      if (!data || !data.pdf) {
        throw new Error(`Tesseract did not return a PDF for page ${i + 1}`);
      }
      ocrPdfPages.push(data.pdf);
    }
  } finally {
    await worker.terminate().catch(() => {});
  }

  return ocrPdfPages;
}

/* --------------------------------------------------------------------- */
/* Resume list: extension fetch, with open-tab fallback                  */
/* --------------------------------------------------------------------- */

async function getResumeList() {
  const a = await RIO.getResumesViaExtensionFetch();
  if (a.ok && a.body) {
    const parsed = tryParse(a.body);
    if (parsed) return parsed;
    // 200 but non-JSON (HTML login page) — fall through to tab fallback.
  }

  const viaTab = await getResumesViaActiveTab();
  if (viaTab) {
    const parsed = tryParse(viaTab);
    if (parsed) return parsed;
  }

  if (a.networkError) {
    throw new RIO.AppError("Network error — could not reach resume.io. Check your connection and try again.", a.detail);
  }
  if (a.status === 401 || a.status === 403 || a.ok || a.status === 0) {
    throw new RIO.AppError(
      "You are not logged in to resume.io (or your session expired). " +
      "Open resume.io, log in, keep that tab open, then try again."
    );
  }
  throw new RIO.AppError(
    `resume.io returned HTTP ${a.status}. You may be logged out, or the API may have changed.`,
    a.body && a.body.slice(0, 200)
  );
}

async function getResumesViaActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !/^https:\/\/([a-z0-9-]+\.)?resume\.io\//i.test(tab.url || "")) {
      return null;
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        try {
          const r = await fetch("https://resume.io/api/app/resumes", {
            credentials: "include",
            headers:     { Accept: "application/json" },
            cache:       "no-store",
          });
          return { ok: r.ok, status: r.status, body: await r.text() };
        } catch (e) {
          return { ok: false, status: 0, body: "", err: String(e) };
        }
      },
    });
    const r = results && results[0] && results[0].result;
    return r && r.ok && r.body ? r.body : null;
  } catch (_) {
    return null;
  }
}

/* --------------------------------------------------------------------- */
/* Saving the PDF                                                        */
/* --------------------------------------------------------------------- */

async function downloadBlob(blob, filename) {
  // 1) Background worker via data: URL (survives popup closing).
  try {
    const dataUrl = await RIO.blobToDataURL(blob);
    const resp    = await chrome.runtime.sendMessage({ type: "DOWNLOAD_PDF", dataUrl, filename });
    if (resp && resp.ok) return;
  } catch (_) { /* fall through */ }

  // 2) Direct chrome.downloads from popup (blob URL).
  try {
    const url = URL.createObjectURL(blob);
    await chrome.downloads.download({ url, filename, saveAs: false });
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  } catch (_) { /* fall through */ }

  // 3) Last resort: anchor click.
  try {
    const url = URL.createObjectURL(blob);
    const a   = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  } catch (e) {
    throw new RIO.AppError("The browser blocked or failed the file download.", String((e && e.message) || e));
  }
}

function tryParse(body) {
  try { return RIO.parseResumes(body); } catch (_) { return null; }
}
