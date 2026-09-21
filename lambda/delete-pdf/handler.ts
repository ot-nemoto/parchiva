import { createHash } from "node:crypto";
import {
  type CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import { DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";
import { OBJECTS_PREFIX } from "../../cdk/lib/config";
import { HttpError, jsonResponse, toErrorResponse } from "../common/http";
import { getManifest, updateManifest } from "../common/manifest";

const ID_PATTERN = /^[0-9a-f]{32}$/;

export interface DeletePdfDependencies {
  s3: S3Client;
  cloudfront: CloudFrontClient;
  bucket: string;
  getDistributionId: () => Promise<string>;
}

function rawBody(event: APIGatewayProxyEventV2): Buffer {
  return event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64")
    : Buffer.from(event.body ?? "", "utf-8");
}

/**
 * Validates the request and returns the id to delete. Beyond input validation,
 * the content-type and x-amz-content-sha256 checks are the CSRF defense (see
 * docs/delete-pdf-design.md decision 5): a cross-site page can't send
 * `content-type: application/json` (or a custom header) without a CORS
 * preflight, which this endpoint never approves.
 */
function parseRequest(event: APIGatewayProxyEventV2): string {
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

  const body = rawBody(event);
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
  const id =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>).id
      : undefined;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new HttpError(400, "id must be a 32-character hex string");
  }
  return id;
}

/**
 * Deletes a confirmed PDF: (1) the S3 object, (2) its CloudFront cache entry,
 * (3) its manifest.json entry, in that order. Any failure returns 500 and
 * leaves the manifest entry in place, so the same delete can simply be re-run
 * (every step is idempotent) - see docs/delete-pdf-design.md decision 2.
 *
 * Takes its clients as parameters (rather than module-level globals) so the
 * handler is directly testable against fakes.
 */
export function createHandler(deps: DeletePdfDependencies) {
  return async (
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyResultV2> => {
    try {
      return await handleRequest(deps, event);
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}

async function handleRequest(
  { s3, cloudfront, bucket, getDistributionId }: DeletePdfDependencies,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const id = parseRequest(event);

  const { manifest } = await getManifest(s3, bucket);
  const entry = manifest.items.find((item) => item.id === id);
  if (!entry) {
    throw new HttpError(404, "no such pdf");
  }
  // A pending entry may still have its upload in flight; deleting it would
  // orphan the object once it lands (update-manifest would find no entry).
  if (entry.status !== "confirmed") {
    throw new HttpError(
      409,
      "pdf is not confirmed yet (its upload may still be in progress)",
    );
  }
  // manifest.json is hand-editable, and issue-upload-url always builds the key
  // as objects/{id}.pdf. If they disagree, deleting entry.key could remove
  // (and invalidate) a different PDF's object, so refuse rather than guess -
  // it has to be fixed in manifest.json by hand. (The IAM policy is also
  // scoped to objects/*, as a second line of defense.)
  const expectedKey = `${OBJECTS_PREFIX}${id}.pdf`;
  if (entry.key !== expectedKey) {
    throw new HttpError(
      409,
      `the manifest entry's key does not match its id (expected ${expectedKey}); fix manifest.json by hand`,
    );
  }

  // Resolved up front so a configuration problem fails before anything is deleted.
  const distributionId = await getDistributionId();

  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: entry.key }));

  // Same validated key as the delete above, so they can't point at different objects.
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: `${id}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${entry.key}`] },
      },
    }),
  );

  await updateManifest(s3, bucket, (current) => {
    const index = current.items.findIndex((item) => item.id === id);
    if (index === -1) {
      // A concurrent delete of the same id already removed it; nothing left to do.
      return false;
    }
    current.items.splice(index, 1);
    return true;
  });

  return jsonResponse(200, { id });
}
