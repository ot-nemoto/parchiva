import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { S3Handler } from "aws-lambda";
import { requireEnv } from "../common/env";
import { updateManifest } from "../common/manifest";

const DATA_BUCKET_NAME = requireEnv("DATA_BUCKET_NAME");

const s3 = new S3Client({});

function decodeS3Key(key: string): string {
  return decodeURIComponent(key.replace(/\+/g, " "));
}

export const handler: S3Handler = async (event) => {
  // Process records independently (concurrently) so one bad record (e.g. no
  // matching manifest entry) can't block confirmation of the others in the
  // same batch; updateManifest's optimistic-locking retry already makes
  // concurrent writes to manifest.json safe.
  const results = await Promise.allSettled(
    event.Records.map((record) =>
      confirmEntry(decodeS3Key(record.s3.object.key)),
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

async function confirmEntry(key: string): Promise<void> {
  const head = await s3.send(
    new HeadObjectCommand({ Bucket: DATA_BUCKET_NAME, Key: key }),
  );

  await updateManifest(s3, DATA_BUCKET_NAME, (manifest) => {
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
