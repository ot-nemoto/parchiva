import type { APIGatewayProxyResultV2 } from "aws-lambda";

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
