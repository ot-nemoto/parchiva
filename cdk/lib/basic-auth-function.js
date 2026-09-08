// biome-ignore lint/correctness/noUnusedVariables: CloudFront Functions calls the top-level "handler" function by convention, not via export/import.
function handler(event) {
  const request = event.request;
  const headers = request.headers;
  const expected = "Basic __BASIC_AUTH_VALUE__";

  if (!headers.authorization || headers.authorization.value !== expected) {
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
