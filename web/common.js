// Shared between app.js (list/delete) and upload.js (upload form) - mirrors the
// lambda/common/ convention on the server side. A native ES module (imported
// by each page's own script), not a bundled/built one.

// The bundled PDF viewer (built from viewer/ into web/viewer/) is served from
// this same origin, so it reads objects/* PDFs without any CORS headers.
// Must name index.html explicitly: CloudFront's defaultRootObject only
// applies to "/", and the S3 (OAC) origin has no directory indexes, so
// "/viewer/" would request the nonexistent key "viewer/" and get a 403.
const PDF_VIEWER_PATH = "/viewer/index.html";

export function buildPdfViewerUrl(key) {
  // The viewer's ?pdf= only accepts an absolute http(s) URL, so resolve `key`
  // (e.g. "objects/abc....pdf") against this page first. document.baseURI
  // (not location.origin) as the resolution base: if this page were ever
  // loaded with an opaque origin (e.g. a sandboxed iframe without
  // allow-same-origin), location.origin serializes to the literal string
  // "null", which new URL() can't parse as a base and throws - baseURI still
  // resolves to a real URL in that case.
  const absolutePdfUrl = new URL(`/${key}`, document.baseURI).href;
  const viewerUrl = new URL(PDF_VIEWER_PATH, document.baseURI);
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

// CloudFront's Origin Access Control signs each request with SigV4 before
// forwarding it to a Lambda Function URL, and Lambda's AWS_IAM auth verifies
// that signature - which requires the payload hash to be signed (Lambda
// rejects UNSIGNED-PAYLOAD). CloudFront only signs the hash actually present
// in the x-amz-content-sha256 header; it doesn't compute it from the body
// itself. See
// https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html
// ("If you use PUT or POST methods with your Lambda function URL...").
async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * POSTs JSON to a same-origin /api/* endpoint (a Lambda Function URL behind
 * CloudFront OAC). Resolves with { ok, status, body } - `body` is the parsed
 * JSON response, or {} if it wasn't JSON; rejects only on a network error.
 */
export async function postJson(path, payload) {
  const requestBody = JSON.stringify(payload);
  const response = await fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-amz-content-sha256": await sha256Hex(requestBody),
    },
    body: requestBody,
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && !body.message) {
    // The login ran out. Say so rather than jumping to the login page, which
    // would throw away whatever has been typed into the page's form.
    body.message =
      "ログインの期限が切れています。別のタブでこのサイトを開いてログインしてください";
  }
  return { ok: response.ok, status: response.status, body };
}

/** Opens the login page, which comes back to the current page afterwards. */
export function redirectToLogin() {
  const next = location.pathname + location.search;
  location.replace(`/login.html?next=${encodeURIComponent(next)}`);
}

/** Wires up the header's logout button. */
export function setUpLogoutButton() {
  const button = document.getElementById("logoutBtn");
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const { ok } = await postJson("/auth/logout", {});
      if (ok) {
        location.replace("/login.html");
        return;
      }
    } catch (error) {
      console.error(error);
    }
    button.disabled = false;
    alert("ログアウトに失敗しました。もう一度お試しください。");
  });
}

// Mirrors of the server-side limits in lambda/common/validation.ts (used for
// the forms' maxlength / tag count); keep the two in sync.
export const MAX_TITLE_LENGTH = 200;
export const MAX_TAG_LENGTH = 50;
export const MAX_TAG_COUNT = 50;
export const MAX_DESCRIPTION_LENGTH = 2000;

/**
 * Whether a response says the PDF no longer exists: delete-pdf and
 * update-metadata answer an unknown id with a 404 whose message is exactly
 * "no such pdf". Any other 404 (a misrouted or not-yet-deployed /api/*
 * endpoint, an origin error) proves nothing about the PDF, so it must not be
 * treated as "already gone".
 */
export function isNoSuchPdf(status, body) {
  return status === 404 && body.message === "no such pdf";
}
