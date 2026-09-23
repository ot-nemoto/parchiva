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
import {
  HttpError,
  jsonResponse,
  parseJsonPost,
  toErrorResponse,
} from "../common/http";
import { getManifest, updateManifest } from "../common/manifest";
import { parseEntryId } from "../common/validation";

export interface DeletePdfDependencies {
  s3: S3Client;
  cloudfront: CloudFrontClient;
  bucket: string;
  getDistributionId: () => Promise<string>;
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
  const id = parseEntryId(parseJsonPost(event).id);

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
  // A thumbnail may not exist yet (still generating, or generation failed) -
  // see docs/pdf-thumbnail-design.md decision 9.
  if (entry.thumbnailKey) {
    await s3.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: entry.thumbnailKey }),
    );
  }

  // Same validated keys as the delete(s) above, so they can't point at
  // different objects. Both paths are invalidated in the one call.
  const paths = [`/${entry.key}`];
  if (entry.thumbnailKey) {
    paths.push(`/${entry.thumbnailKey}`);
  }
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: `${id}-${Date.now()}`,
        Paths: { Quantity: paths.length, Items: paths },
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
