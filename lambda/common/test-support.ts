import { createHash } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";

/** A Function URL event for a JSON POST, with a correct x-amz-content-sha256 unless overridden. */
export function makeJsonPostEvent(
  payload: unknown,
  overrides: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    isBase64Encoded?: boolean;
    /** Send this x-amz-content-sha256 instead of the correct hash of the body; null omits the header. */
    sha256?: string | null;
  } = {},
): APIGatewayProxyEventV2 {
  const body = overrides.body ?? JSON.stringify(payload);
  const bodyBytes = overrides.isBase64Encoded
    ? Buffer.from(body, "base64")
    : Buffer.from(body, "utf-8");
  const sha256 =
    overrides.sha256 === undefined
      ? createHash("sha256").update(bodyBytes).digest("hex")
      : overrides.sha256;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(sha256 === null ? {} : { "x-amz-content-sha256": sha256 }),
    ...overrides.headers,
  };
  return {
    headers,
    body,
    isBase64Encoded: overrides.isBase64Encoded ?? false,
    requestContext: { http: { method: overrides.method ?? "POST" } },
  } as unknown as APIGatewayProxyEventV2;
}
