// biome-ignore lint/correctness/noUnusedVariables: CloudFront Functions calls the top-level "handler" function by convention, not via export/import.
function handler(event) {
  const request = event.request;

  // A CORS preflight (OPTIONS) request never carries the eventual request's
  // real payload - the browser is only asking "would this be allowed?" and
  // requires a 2xx response with CORS headers to proceed. The origin (S3)
  // has no CORS configuration of its own, so this short-circuits here rather
  // than forwarding OPTIONS to origin, which would otherwise reach S3 and
  // get a non-2xx response that fails the browser's preflight check even if
  // a response-headers policy attached the right CORS headers to it.
  if (request.method === "OPTIONS") {
    return {
      statusCode: 204,
      statusDescription: "No Content",
      headers: {
        "access-control-allow-origin": { value: "*" },
        "access-control-allow-methods": { value: "GET, HEAD, OPTIONS" },
        "access-control-allow-headers": { value: "*" },
        "access-control-max-age": { value: "86400" },
      },
    };
  }

  return request;
}
