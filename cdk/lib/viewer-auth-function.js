// Runs on every viewer request, for every path (see withViewerAuth in
// parchiva-stack.ts). Lets a request through if it is for the login page
// itself or carries a valid session cookie (issued by lambda/auth). See
// docs/login-design.md.
// biome-ignore lint/style/useNodejsImportProtocol: CloudFront Functions only knows this module as "crypto".
const crypto = require("crypto");

const SIGNING_KEY = "__SESSION_SIGNING_KEY__";
const SESSION_SUBJECT = "__SESSION_SUBJECT__";
const SESSION_COOKIE = "__SESSION_COOKIE__";

// What a logged-out browser needs to log in. Exact paths only - a prefix
// match could be widened by "..", encoded slashes and the like.
const PUBLIC_PATHS = [
  "/login.html",
  "/login.js",
  "/common.js",
  "/style.css",
  "/icon.svg",
  "/apple-touch-icon.png",
  "/auth/start",
  "/auth/verify",
  "/auth/logout",
];

// biome-ignore lint/correctness/noUnusedVariables: CloudFront Functions calls the top-level "handler" function by convention, not via export/import.
function handler(event) {
  const request = event.request;

  if (PUBLIC_PATHS.indexOf(request.uri) !== -1) {
    return request;
  }

  const cookie = request.cookies[SESSION_COOKIE];
  if (isValidSession(cookie ? cookie.value : "")) {
    return request;
  }

  if (isPageNavigation(request)) {
    const next = request.uri + queryStringOf(request.querystring);
    return redirect(`/login.html?next=${encodeURIComponent(next)}`);
  }
  // The pages handle this themselves (web/common.js).
  return {
    statusCode: 401,
    statusDescription: "Unauthorized",
    headers: { "cache-control": { value: "no-store" } },
  };
}

function headerValue(request, name) {
  const header = request.headers[name];
  return header ? header.value : "";
}

function redirect(location) {
  return {
    statusCode: 302,
    statusDescription: "Found",
    headers: {
      location: { value: location },
      "cache-control": { value: "no-store" },
    },
  };
}

// Whether to answer with the login page rather than an error: true when the
// browser is opening a page, false for fetch(), <img> and the like.
function isPageNavigation(request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const dest = headerValue(request, "sec-fetch-dest");
  if (dest) {
    return dest === "document";
  }
  return headerValue(request, "accept").indexOf("text/html") !== -1;
}

function queryStringOf(querystring) {
  const pairs = [];
  Object.keys(querystring || {}).forEach((name) => {
    const entry = querystring[name];
    (entry.multiValue || [entry]).forEach((item) => {
      pairs.push(`${name}=${item.value}`);
    });
  });
  return pairs.length > 0 ? `?${pairs.join("&")}` : "";
}

// The cookie is "v1.<expiry, unix seconds>.<signature>"; must stay in step
// with createSessionToken in lambda/auth/session.ts.
function isValidSession(token) {
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    parts[0] !== "v1" ||
    !/^[0-9]{1,12}$/.test(parts[1])
  ) {
    return false;
  }
  if (Number(parts[1]) <= Date.now() / 1000) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", SIGNING_KEY)
    .update(`parchiva-session.v1.${parts[1]}.${SESSION_SUBJECT}`)
    .digest("base64url");
  return constantTimeEquals(parts[2], expected);
}

// CloudFront Functions' crypto module has no timingSafeEqual, so this
// compares every character regardless of an early mismatch instead of using
// `!==`/`===`, which would short-circuit and leak how many leading characters
// matched via response-time differences.
function constantTimeEquals(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
