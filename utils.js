/*
 * utils.js — pure data + PDF logic for the Resume.io PDF Downloader.
 *
 * No chrome.* calls in this file. All Chrome orchestration lives in popup.js /
 * background.js so this can be unit-tested under Node.
 *
 * How a Resume.io PDF is produced:
 *   1. GET https://resume.io/api/app/resumes  (user's cookies) -> renderingToken
 *   2. GET https://ssr.resume.tools/meta/<token>?cache=<ts>   -> page metadata
 *   3. For each page: GET https://ssr.resume.tools/to-image/<token>-<N>.jpeg?...&size=2000
 *      (Render server caps at 2000; above this silently returns a loading placeholder.)
 *      Retry until blob is larger than the placeholder threshold.
 *   4. Run Tesseract.js OCR on each page image to generate a native OCR PDF page.
 *   5. Merge those PDF pages and re-apply clickable links from metadata.
 */

(function (global) {
  "use strict";

  const RENDER_BASE  = "https://ssr.resume.tools";
  const RESUMES_API  = "https://resume.io/api/app/resumes";
  // Hard cap on the render server: size > 2000 silently returns a placeholder.
  const IMAGE_SIZE   = 2000;
  const IMAGE_FORMAT = "jpeg";

  // Bytes below this indicate a loading placeholder, not the real page image.
  const PLACEHOLDER_THRESHOLD_BYTES = 80_000;

  // Safety-net retry settings (size=2000 is served instantly; retries guard
  // against transient failures).
  const IMAGE_RETRY_MAX      = 4;
  const IMAGE_RETRY_DELAY_MS = 2000;

  /** User-facing error. `detail` is logged to the console only. */
  class AppError extends Error {
    constructor(userMessage, detail) {
      super(userMessage);
      this.name   = "AppError";
      this.detail = detail;
    }
  }

  /** Cache-busting timestamp matching what resume.io sends. */
  function cacheBuster() {
    return new Date().toISOString();
  }

  /* --------------------------------------------------------------------- */
  /* 1. Resume list                                                        */
  /* --------------------------------------------------------------------- */

  async function getResumesViaExtensionFetch() {
    try {
      const res = await fetch(RESUMES_API, {
        method:      "GET",
        credentials: "include",
        headers:     { Accept: "application/json" },
        cache:       "no-store",
      });
      const body = await res.text();
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      return { ok: false, networkError: true, status: 0, body: "", detail: String((e && e.message) || e) };
    }
  }

  function parseResumes(bodyText) {
    try {
      return JSON.parse(bodyText);
    } catch (e) {
      throw new AppError(
        "resume.io returned an unexpected (non-JSON) response. The API may have changed, or you may be logged out.",
        e.message
      );
    }
  }

  function pickFirstResume(json) {
    const list = Array.isArray(json && json.resumes)
      ? json.resumes
      : (Array.isArray(json) ? json : null);

    if (!list) {
      throw new AppError(
        "Unexpected response from resume.io (no resume list found). The API may have changed.",
        safeSnippet(json)
      );
    }
    if (!list.length) {
      throw new AppError("No resumes were found on your resume.io account.");
    }

    const r = list[0];
    const token = r.renderingToken || r.renderToken || r.rendering_token;
    if (!token) {
      throw new AppError(
        "Could not find a rendering token for your resume (resume.io API may have changed).",
        safeSnippet(r)
      );
    }
    const name =
      r.displayName || r.name || r.title ||
      (r.contents && r.contents.title) || "Resume";

    return { id: r.id, name, token };
  }

  /* --------------------------------------------------------------------- */
  /* 2. Metadata                                                           */
  /* --------------------------------------------------------------------- */

  async function resolveMeta(token) {
    const cache      = cacheBuster();
    const candidates = [token, "ssid-" + token];
    let   lastStatus = null;

    for (const prefixedToken of candidates) {
      const url = `${RENDER_BASE}/meta/${prefixedToken}?cache=${encodeURIComponent(cache)}`;
      let res;
      try {
        res = await fetch(url, {
          method:  "GET",
          cache:   "no-store",
          headers: { Referer: "https://resume.io/", Origin: "https://resume.io" },
        });
      } catch (e) {
        throw new AppError(
          "Network error contacting resume.io's render service. Check your connection.",
          e.message
        );
      }
      lastStatus = res.status;
      if (!res.ok) continue;

      let meta;
      try { meta = JSON.parse(await res.text()); } catch (_) { continue; }

      if (meta && Array.isArray(meta.pages) && meta.pages.length) {
        return { prefixedToken, meta };
      }
    }

    throw new AppError(
      "Could not load your resume layout from resume.io. The rendering token may be invalid or the render API changed.",
      "meta resolve failed; last HTTP status " + lastStatus
    );
  }

  /* --------------------------------------------------------------------- */
  /* 3. Page images (with placeholder detection + retry polling)           */
  /* --------------------------------------------------------------------- */

  /**
   * Fetch one page image. Retries until the blob exceeds the placeholder
   * threshold (the render server returns a tiny black PNG for invalid / too-large
   * size parameters; with size=2000 this should not trigger but we keep the
   * retry as a safety net). Returns { dataUrl, mimeType, width, height }.
   */
  async function fetchPageImage(prefixedToken, page, cache, onRetry) {
    for (let attempt = 0; attempt <= IMAGE_RETRY_MAX; attempt++) {
      if (attempt > 0) {
        onRetry && onRetry(attempt, IMAGE_RETRY_MAX);
        await sleep(IMAGE_RETRY_DELAY_MS);
      }

      const url =
        `${RENDER_BASE}/to-image/${prefixedToken}-${page}.${IMAGE_FORMAT}` +
        `?cache=${encodeURIComponent(cache)}&size=${IMAGE_SIZE}`;
      let res;
      try {
        res = await fetch(url, {
          method:  "GET",
          cache:   "no-store",
          headers: { Referer: "https://resume.io/", Origin: "https://resume.io" },
        });
      } catch (e) {
        if (attempt >= IMAGE_RETRY_MAX) {
          throw new AppError(`Network error downloading page ${page}.`, e.message);
        }
        continue;
      }

      if (!res.ok) {
        if (attempt >= IMAGE_RETRY_MAX) {
          throw new AppError(`Failed to download page ${page} (HTTP ${res.status}).`, "");
        }
        continue;
      }

      const blob = await res.blob();

      if (blob.size < PLACEHOLDER_THRESHOLD_BYTES && attempt < IMAGE_RETRY_MAX) {
        continue; // loading placeholder — retry
      }

      if (blob.size < PLACEHOLDER_THRESHOLD_BYTES) {
        throw new AppError(
          "The resume render server kept returning a loading placeholder. " +
          "Open your resume in the resume.io editor, wait for it to load fully, then try again.",
          `blob.size=${blob.size} after ${attempt + 1} attempts`
        );
      }

      const dataUrl = await blobToDataURL(blob);
      const dims    = parseImageDimensions(dataUrl);
      return {
        dataUrl,
        mimeType: blob.type || "image/jpeg",
        width:    (dims && dims.width)  || null,
        height:   (dims && dims.height) || null,
      };
    }

    throw new AppError("Unexpected error fetching page image.", "");
  }

  /* --------------------------------------------------------------------- */
  /* 4. PDF assembly                                                       */
  /* --------------------------------------------------------------------- */

  /**
   * Build the PDF from page images + metadata.
   *
   * @param {object}   meta         Page metadata from ssr.resume.tools/meta/.
   * @param {object[]} imageResults Array of { dataUrl, mimeType, width, height }.
   * @param {Uint8Array[]?} ocrPdfPages Optional: one native Tesseract OCR PDF
   *                                    byte array per page. When provided, we
   *                                    merge those pages instead of building a
   *                                    manual text layer with jsPDF.
   */
  async function buildPdfBlob(meta, imageResults, ocrPdfPages) {
    if (Array.isArray(ocrPdfPages) && ocrPdfPages.length) {
      return buildSearchablePdfBlob(meta, ocrPdfPages);
    }

    const jsPDFCtor = global.jspdf && global.jspdf.jsPDF;
    if (!jsPDFCtor) {
      throw new AppError("The PDF engine failed to load.", "window.jspdf.jsPDF is undefined");
    }

    let doc;
    meta.pages.forEach((p, i) => {
      const vw = (p.viewport && p.viewport.width)  || 794;
      const vh = (p.viewport && p.viewport.height) || 1123;
      const orientation = vw > vh ? "landscape" : "portrait";

      if (i === 0) {
        doc = new jsPDFCtor({ unit: "pt", format: [vw, vh], orientation, compress: true });
      } else {
        doc.addPage([vw, vh], orientation);
      }

      const pw = doc.internal.pageSize.getWidth();
      const ph = doc.internal.pageSize.getHeight();

      // 1. Background image (fills the page).
      const { dataUrl, mimeType, width: imgW, height: imgH } = imageResults[i];
      const fmt = detectImageFormat(dataUrl, mimeType);
      doc.addImage(dataUrl, fmt, 0, 0, pw, ph, undefined, "FAST");

      // 2. Hyperlinks from metadata.
      const sx = pw / vw;
      const sy = ph / vh;
      const links = Array.isArray(p.links) ? p.links : [];
      links.forEach((l) => {
        try {
          if (l && typeof l.url === "string") {
            doc.link(
              (l.left  || 0) * sx, (l.top    || 0) * sy,
              (l.width || 0) * sx, (l.height || 0) * sy,
              { url: l.url }
            );
          }
        } catch (_) { /* never let a bad link break the whole PDF */ }
      });

    });

    return doc.output("blob");
  }

  async function buildSearchablePdfBlob(meta, ocrPdfPages) {
    const PDFLib = global.PDFLib;
    if (!PDFLib || !PDFLib.PDFDocument) {
      throw new AppError("The searchable PDF engine failed to load.", "window.PDFLib.PDFDocument is undefined");
    }

    const { PDFDocument, PDFName, PDFArray, PDFString } = PDFLib;
    const outDoc = await PDFDocument.create();

    for (let i = 0; i < ocrPdfPages.length; i++) {
      const pageDoc = await PDFDocument.load(ocrPdfPages[i]);
      const [copiedPage] = await outDoc.copyPages(pageDoc, [0]);
      outDoc.addPage(copiedPage);

      const metaPage = meta.pages[i];
      if (!metaPage) continue;
      addPdfLibLinks(outDoc, copiedPage, metaPage, PDFName, PDFArray, PDFString);
    }

    const bytes = await outDoc.save({ useObjectStreams: false });
    return new Blob([bytes], { type: "application/pdf" });
  }

  function addPdfLibLinks(doc, page, metaPage, PDFName, PDFArray, PDFString) {
    const viewport = metaPage && metaPage.viewport || {};
    const pageWidth = page.getWidth();
    const pageHeight = page.getHeight();
    const viewWidth = viewport.width || pageWidth || 1;
    const viewHeight = viewport.height || pageHeight || 1;
    const scaleX = pageWidth / viewWidth;
    const scaleY = pageHeight / viewHeight;

    let annots = page.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) {
      annots = doc.context.obj([]);
      page.node.set(PDFName.of("Annots"), annots);
    }

    const links = Array.isArray(metaPage.links) ? metaPage.links : [];
    links.forEach((link) => {
      try {
        if (!link || typeof link.url !== "string") return;
        const left = (link.left || 0) * scaleX;
        const top = (link.top || 0) * scaleY;
        const width = (link.width || 0) * scaleX;
        const height = (link.height || 0) * scaleY;
        const bottom = pageHeight - top - height;
        const rect = [left, bottom, left + width, bottom + height];

        const annotation = doc.context.obj({
          Type: "Annot",
          Subtype: "Link",
          Rect: rect,
          Border: [0, 0, 0],
          A: {
            Type: "Action",
            S: "URI",
            URI: PDFString.of(link.url),
          },
        });

        const annotationRef = doc.context.register(annotation);
        annots.push(annotationRef);
      } catch (_) { /* never let a bad link break the whole PDF */ }
    });
  }

  /* --------------------------------------------------------------------- */
  /* Image header parsing (pure JS, works in browser and Node)            */
  /* --------------------------------------------------------------------- */

  /**
   * Extract pixel dimensions from a JPEG or PNG data URL without a DOM
   * Image element — works in both browser and Node.js.
   *
   * Decodes only the first 2 KB of the image payload (enough to reach the
   * IHDR chunk in PNG or the SOF marker in JPEG — confirmed at byte offset
   * 632 for the resume.io JPEG output).
   */
  function parseImageDimensions(dataUrl) {
    const b64 = (dataUrl || "").split(",")[1];
    if (!b64) return null;
    const maxB64 = 2732; // ceil(2048 * 4 / 3) — 2048 raw bytes
    let bytes;
    try {
      const chunk = b64.slice(0, maxB64);
      if (typeof Buffer !== "undefined") {
        bytes = Buffer.from(chunk, "base64");
      } else {
        const bin = atob(chunk);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      }
    } catch (_) { return null; }

    // PNG: magic at [0..3] = 89 50 4E 47; IHDR at byte 8; dims at bytes 16-23.
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      return {
        width:  ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0,
        height: ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0,
      };
    }

    // JPEG: scan for SOF0 (FF C0) or SOF2 (FF C2).
    // SOF layout: FF Cx [len:2] [precision:1] [height:2] [width:2]
    for (let i = 0; i < bytes.length - 8; i++) {
      if (bytes[i] === 0xFF && (bytes[i + 1] === 0xC0 || bytes[i + 1] === 0xC2)) {
        return {
          width:  (bytes[i + 7] << 8) | bytes[i + 8],
          height: (bytes[i + 5] << 8) | bytes[i + 6],
        };
      }
    }
    return null;
  }

  /* --------------------------------------------------------------------- */
  /* Helpers                                                               */
  /* --------------------------------------------------------------------- */

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader   = new FileReader();
      reader.onload  = () => resolve(reader.result);
      reader.onerror = () => reject(new AppError("Failed to read downloaded image data.", "FileReader error"));
      reader.readAsDataURL(blob);
    });
  }

  /** Infer the format string jsPDF expects from a data URL / MIME type. */
  function detectImageFormat(dataUrl, mimeType) {
    const prefix = (dataUrl || "").slice(0, 30).toLowerCase();
    if (prefix.includes("image/png"))  return "PNG";
    if (prefix.includes("image/webp")) return "WEBP";
    const mt = (mimeType || "").toLowerCase();
    if (mt.includes("png"))  return "PNG";
    if (mt.includes("webp")) return "WEBP";
    return "JPEG";
  }

  function sanitizeFilename(name) {
    let base = (name && String(name).trim()) || "Resume";
    base = base
      .replace(/[^A-Za-z0-9 ._()\-]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    if (!base) base = "Resume";
    return /\.pdf$/i.test(base) ? base : base + ".pdf";
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function safeSnippet(obj) {
    try { return JSON.stringify(obj).slice(0, 200); } catch (_) { return String(obj); }
  }

  // Public API
  global.RIO = {
    AppError,
    cacheBuster,
    getResumesViaExtensionFetch,
    parseResumes,
    pickFirstResume,
    resolveMeta,
    fetchPageImage,
    buildPdfBlob,
    blobToDataURL,
    detectImageFormat,
    parseImageDimensions,
    sanitizeFilename,
    RESUMES_API,
    RENDER_BASE,
    IMAGE_RETRY_MAX,
    IMAGE_RETRY_DELAY_MS,
    PLACEHOLDER_THRESHOLD_BYTES,
  };
})(typeof window !== "undefined" ? window : globalThis);
