import { createHash } from "node:crypto";
import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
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

/**
 * Fake CloudFrontClient covering CreateInvalidation only, shared by
 * delete-pdf and generate-thumbnail's tests. `onSend` lets a caller record
 * this call in its own combined call-order list (e.g. interleaved with S3
 * calls) in addition to the `invalidations` this returns.
 */
export function makeFakeCloudFront(
  options: {
    /** CreateInvalidation fails (to exercise a "not caught, throws" path). */
    fails?: boolean;
    onSend?: (commandName: string) => void;
  } = {},
) {
  const invalidations: Array<{
    distributionId: string;
    callerReference: string;
    paths: string[];
  }> = [];
  const cloudfront = {
    send: async (command: {
      constructor: { name: string };
      input: {
        DistributionId?: string;
        InvalidationBatch?: {
          CallerReference?: string;
          Paths?: { Items?: string[] };
        };
      };
    }) => {
      options.onSend?.(command.constructor.name);
      if (command.constructor.name !== "CreateInvalidationCommand") {
        throw new Error(
          `unexpected CloudFront command ${command.constructor.name}`,
        );
      }
      if (options.fails) {
        throw new Error("simulated CloudFront failure");
      }
      invalidations.push({
        distributionId: command.input.DistributionId as string,
        callerReference: command.input.InvalidationBatch
          ?.CallerReference as string,
        paths: command.input.InvalidationBatch?.Paths?.Items ?? [],
      });
      return {};
    },
  } as unknown as CloudFrontClient;

  return { cloudfront, invalidations };
}
