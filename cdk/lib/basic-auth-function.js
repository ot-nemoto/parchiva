// biome-ignore lint/correctness/noUnusedVariables: CloudFront Functions calls the top-level "handler" function by convention, not via export/import.
function handler(event) {
  const request = event.request;
  const headers = request.headers;
  const expectedCredentials = "__BASIC_AUTH_VALUE__";
  // Not written as an optional chain: not yet confirmed as supported by the
  // CloudFront Functions JS 2.0 runtime, and this form is unambiguously safe.
  // biome-ignore lint/complexity/useOptionalChain: see above
  const authorization = headers.authorization && headers.authorization.value;

  if (!isValidBasicAuth(authorization, expectedCredentials)) {
    return {
      statusCode: 401,
      statusDescription: "Unauthorized",
      headers: {
        "www-authenticate": { value: 'Basic realm="pdf-archive"' },
      },
    };
  }

  return request;
}

function isValidBasicAuth(authorization, expectedCredentials) {
  if (typeof authorization !== "string") {
    return false;
  }

  // "Basic" per RFC 7235 is a case-insensitive scheme token; only the
  // credentials themselves (after the space) are compared byte-for-byte.
  const spaceIndex = authorization.indexOf(" ");
  if (
    spaceIndex === -1 ||
    authorization.slice(0, spaceIndex).toLowerCase() !== "basic"
  ) {
    return false;
  }

  return constantTimeEquals(
    authorization.slice(spaceIndex + 1),
    expectedCredentials,
  );
}

// CloudFront Functions' JS runtime has no crypto module (no timingSafeEqual),
// so this compares every character regardless of an early mismatch instead
// of using `!==`/`===`, which would short-circuit and leak how many leading
// characters matched via response-time differences.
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
