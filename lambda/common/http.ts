import { createHash } from "node:crypto";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";

/** Thrown for errors that should be returned to the caller as-is (4xx). */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Maps a thrown error to a response: HttpError as-is, anything else as an opaque 500. */
export function toErrorResponse(error: unknown): APIGatewayProxyResultV2 {
  if (error instanceof HttpError) {
    return jsonResponse(error.statusCode, { message: error.message });
  }
  console.error(error);
  return jsonResponse(500, { message: "internal server error" });
}

/**
 * Validates a JSON POST request and returns its body as an object. Besides
 * plain input validation, the method / content-type / x-amz-content-sha256
 * checks are the CSRF defense for these Basic-Auth-protected, state-changing
 * endpoints (see docs/delete-pdf-design.md decision 5): a cross-site page can't
 * send `content-type: application/json` (or a custom header) without a CORS
 * preflight, which these endpoints never approve (non-POST, including OPTIONS,
 * gets a 405 with no CORS headers).
 */
export function parseJsonPost(
  event: APIGatewayProxyEventV2,
): Record<string, unknown> {
  if (event.requestContext.http.method !== "POST") {
    throw new HttpError(405, "method must be POST");
  }

  const mediaType = (event.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    throw new HttpError(415, "content-type must be application/json");
  }

  const body = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64")
    : Buffer.from(event.body ?? "", "utf-8");
  const expectedHash = createHash("sha256").update(body).digest("hex");
  if (event.headers["x-amz-content-sha256"] !== expectedHash) {
    throw new HttpError(
      400,
      "x-amz-content-sha256 must be the SHA-256 (hex) of the request body",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf-8"));
  } catch {
    throw new HttpError(400, "body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
