import {
  InvocationType,
  InvokeCommand,
  type LambdaClient,
} from "@aws-sdk/client-lambda";
import { HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { S3Handler } from "aws-lambda";
import { OBJECTS_PREFIX } from "../../cdk/lib/config";
import { updateManifest } from "../common/manifest";

export interface UpdateManifestDependencies {
  s3: S3Client;
  lambda: LambdaClient;
  bucket: string;
  generateThumbnailFunctionName: string;
}

function decodeS3Key(key: string): string {
  return decodeURIComponent(key.replace(/\+/g, " "));
}

function idFromKey(key: string): string | undefined {
  if (!key.startsWith(OBJECTS_PREFIX) || !key.endsWith(".pdf")) {
    return undefined;
  }
  return key.slice(OBJECTS_PREFIX.length, -".pdf".length);
}

/**
 * Builds the S3 event handler. Takes its clients as parameters (rather than
 * module-level globals) so the handler is directly testable against fakes.
 */
export function createHandler(deps: UpdateManifestDependencies): S3Handler {
  return async (event) => {
    // Process records independently (concurrently) so one bad record (e.g. no
    // matching manifest entry) can't block confirmation of the others in the
    // same batch; updateManifest's optimistic-locking retry already makes
    // concurrent writes to manifest.json safe.
    const results = await Promise.allSettled(
      event.Records.map((record) =>
        confirmAndTriggerThumbnail(deps, decodeS3Key(record.s3.object.key)),
      ),
    );

    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        `${failures.length}/${results.length} record(s) failed`,
      );
    }
  };
}

async function confirmAndTriggerThumbnail(
  deps: UpdateManifestDependencies,
  key: string,
): Promise<void> {
  await confirmEntry(deps.s3, deps.bucket, key);

  // Fired unconditionally (whether this call just confirmed the entry or it
  // was already confirmed, e.g. a redelivered S3 event) rather than only on
  // an actual pending->confirmed transition: confirmEntry doesn't report
  // which happened, and generate-thumbnail is idempotent (skips if a
  // thumbnail already exists), so gating on that distinction isn't needed -
  // see docs/pdf-thumbnail-design.md decision 2. Never lets a failure here
  // (e.g. throttling) fail this function - confirmation above already
  // succeeded, so there's nothing to retry from this Lambda's own S3 trigger.
  const id = idFromKey(key);
  if (id) {
    try {
      await deps.lambda.send(
        new InvokeCommand({
          FunctionName: deps.generateThumbnailFunctionName,
          InvocationType: InvocationType.Event,
          Payload: JSON.stringify({ id }),
        }),
      );
    } catch (error) {
      console.error("failed to invoke generate-thumbnail", error);
    }
  }
}

async function confirmEntry(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<void> {
  const head = await s3.send(
    new HeadObjectCommand({ Bucket: bucket, Key: key }),
  );

  await updateManifest(s3, bucket, (manifest) => {
    const entry = manifest.items.find((item) => item.key === key);
    if (!entry) {
      throw new Error(`no manifest entry found for key ${key}`);
    }
    if (entry.status === "confirmed") {
      return false; // Already confirmed (e.g. a redelivered S3 event); nothing to do.
    }

    entry.status = "confirmed";
    entry.size = head.ContentLength;
    entry.confirmedAt = new Date().toISOString();
    return true;
  });
}
