/*
 * background.js — MV3 service worker.
 *
 * Owns the actual file download. The popup builds the PDF (it has a DOM, which
 * the PDF library and FileReader need) and hands us a self-contained data: URL.
 * Running the download here means it is registered by the persistent service
 * worker, so it completes even if the popup is closed immediately after.
 */

"use strict";

chrome.runtime.onInstalled.addListener(() => {
  console.log("[Resume.io PDF Downloader] installed and ready.");
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "DOWNLOAD_PDF") return; // not ours

  chrome.downloads
    .download({
      url: msg.dataUrl,                 // data:application/pdf;base64,...
      filename: msg.filename || "Resume.pdf",
      saveAs: false,                    // straight to the Downloads folder
    })
    .then((id) => sendResponse({ ok: true, id }))
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));

  return true; // keep the message channel open for the async sendResponse
});
