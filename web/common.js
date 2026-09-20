// Shared between app.js (listing) and upload.js (upload form) - mirrors the
// lambda/common/ convention on the server side. A native ES module (imported
// by each page's own script), not a bundled/built one.

// pdf-viewer's ?pdf= loader fetches this URL directly from the browser, not
// from this page's origin, so it needs to be absolute (see
// https://github.com/ot-nemoto/pdf-viewer/pull/76).
const PDF_VIEWER_BASE_URL = "https://ot-nemoto.github.io/pdf-viewer/";

export function buildPdfViewerUrl(key) {
  // `key` (e.g. "objects/abc....pdf") is relative to this page's own origin;
  // pdf-viewer runs on a different origin and needs the full URL to fetch it.
  // document.baseURI (not location.origin) as the resolution base: if this
  // page were ever loaded with an opaque origin (e.g. a sandboxed iframe
  // without allow-same-origin), location.origin serializes to the literal
  // string "null", which new URL() can't parse as a base and throws -
  // baseURI still resolves to a real URL in that case.
  const absolutePdfUrl = new URL(`/${key}`, document.baseURI).href;
  const viewerUrl = new URL(PDF_VIEWER_BASE_URL);
  viewerUrl.searchParams.set("pdf", absolutePdfUrl);
  return viewerUrl.href;
}

export function toDownloadFilename(title) {
  // Strip characters that are unsafe (or reserved) in file names across
  // common OSes, and collapse the rest so a downloaded file always ends up
  // with a sane, recognizable name.
  const sanitized = title
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${sanitized || "document"}.pdf`;
}
