# Resume.io PDF Downloader — Chrome Extension (Manifest V3)

One-click download of your Resume.io resume as a **searchable, text-selectable PDF** — straight from the Chrome toolbar. No token copying, no JSON page, no Streamlit.

```
Log into resume.io → open any resume.io page → click the extension → "Download PDF" → PDF saved
```

---

## Features

- **One click** — no manual steps, no token copying
- **Text-selectable PDF** — powered by Tesseract.js OCR (same approach as the [reference Python project](https://github.com/wambugu71/resumeio2pdf_download))
- **High-resolution** — 2000 px page images from Resume.io's render service
- **Hyperlinks preserved** — clickable links from your resume are re-added to the PDF
- **Graceful fallback** — if OCR fails for any reason, you still get an image-only PDF

---

## Installation

> No build step required — it's plain HTML/CSS/JS with bundled libraries.

1. **Download or clone** this repository to your computer
2. Open Chrome and go to `chrome://extensions`
3. Enable **Developer mode** (toggle in the top-right corner)
4. Click **Load unpacked**
5. Select the cloned/downloaded folder
6. The **Resume.io PDF Downloader** icon appears in the toolbar
   *(click the puzzle-piece icon and pin it if you don't see it)*

---

## How to Use

1. **Log in** to [resume.io](https://resume.io) in Chrome
2. Stay on any resume.io page (e.g. your dashboard)
3. Click the extension icon in the toolbar
4. Click **Download PDF**
5. Watch the progress in the popup:
   ```
   Connecting to resume.io…
   Found "My Resume". Downloading…
   Downloading page 1 of 1…
   Loading OCR engine…                    ← first run only (~4 MB, then cached)
   Loading language data…                 ← first run only (~5 MB, then cached)
   OCR: reading text on page 1 of 1…
   Assembling PDF…
   Download Complete — text is selectable ✓
   ```
6. The PDF is saved to your **Downloads folder** as `<Resume Name>.pdf`

> **First run note:** Tesseract's language data (~5 MB) downloads once and is cached in your browser's IndexedDB. Every subsequent run is fast.

---

## Troubleshooting

| Message | What to do |
|---|---|
| "You are not logged in…" | Log in to resume.io and keep a resume.io tab open, then try again |
| "No resumes were found…" | Make sure you have at least one resume on your account |
| "Could not load your resume layout…" | The render token may have expired — try refreshing the resume.io page |
| "Note: OCR skipped… PDF will be image-only" | A network error prevented OCR; the PDF still downloads but text won't be selectable |
| Nothing happens on click | Open DevTools on the popup (right-click → Inspect) and check the Console tab |

---

## Architecture

```
manifest.json                MV3 manifest — permissions, popup, service worker
popup.html / popup.css       Minimal UI: title, button, status line
popup.js                     UI + orchestration (fetch → OCR → PDF → save)
utils.js                     Pure data/PDF logic — no chrome.* calls, unit-testable
background.js                MV3 service worker — owns chrome.downloads.download
vendor/
  jspdf.umd.min.js           PDF generation (bundled — MV3 forbids remote scripts)
  tesseract.min.js           Tesseract.js v5 main library
  tesseract.worker.min.js    Tesseract web worker script
  tesseract-core-simd-lstm.wasm.js   Tesseract WASM wrapper (bundled for MV3 CSP)
  tesseract-core-simd-lstm.wasm      Tesseract WASM binary
icons/                       16 / 48 / 128 px toolbar icons
test/
  headless-test.js           Node.js test harness (45 tests, no account needed)
```

### Why everything is bundled

Chrome MV3's `script-src 'self'` Content Security Policy blocks loading scripts from external URLs — even inside web workers. The Tesseract core WASM and its JavaScript wrapper are bundled locally so the worker can `importScripts` them from the `chrome-extension://` origin (which counts as `'self'`). Language training data is loaded via XHR (binary, not a script), so it can still come from CDN and be cached.

### Data flow

```
popup.js ─▶ resume.io/api/app/resumes        (your session cookies) → renderingToken
         ─▶ ssr.resume.tools/meta/<token>    → page count + dimensions
         ─▶ ssr.resume.tools/to-image/...    → high-res JPEG per page (size=2000)
         ─▶ Tesseract.js OCR                 → word bounding boxes
         ─▶ jsPDF (image + invisible text)   → searchable PDF blob
         ─▶ background.js                    → chrome.downloads.download → saved
```

---

## Resume.io Endpoints Used

| Purpose | Method | URL | Auth |
|---|---|---|---|
| List resumes (get token) | GET | `https://resume.io/api/app/resumes` | Session cookies |
| Page metadata | GET | `https://ssr.resume.tools/meta/<token>?cache=<ts>` | None (token is the capability) |
| Page image | GET | `https://ssr.resume.tools/to-image/<token>-<N>.jpeg?cache=<ts>&size=2000` | None |

**Why `size=2000`?** The render service silently returns a loading placeholder for any size above 2000. This was discovered by probing the live endpoint with the actual rendering token.

---

## Permissions

| Permission | Why |
|---|---|
| `downloads` | Save the PDF to your Downloads folder |
| `activeTab` | Script the active resume.io tab for the cookie fallback |
| `scripting` | Run the resume-list fetch inside the resume.io tab |
| `host_permissions: resume.io/*` | Call the API with your cookies |
| `host_permissions: ssr.resume.tools/*` | Fetch page images without CORS errors |
| `host_permissions: tessdata.projectnaptha.com/*` | Download Tesseract language data (XHR, binary) |

---

## Running the Tests

No Chrome or resume.io account needed:

```bash
node test/headless-test.js
```

Expected output: `==== 45 passed, 0 failed ====`

The test mocks all network requests and builds a real PDF using the bundled jsPDF.

---

## Limitations (Version 1)

- Downloads the **first resume** on your account only. Multi-resume support planned for v2.
- Requires a resume.io tab to be **open and logged in**.
- OCR accuracy is very high for clean resume text but may occasionally mis-read decorative fonts or unusual characters.

---

## Disclaimer

For personal/educational use to export **your own** resume. Not affiliated with Resume.io. If you rely on Resume.io, please support them by subscribing to their service.
