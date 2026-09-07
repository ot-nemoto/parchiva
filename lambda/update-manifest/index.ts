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
  for (const record of event.Records) {
    const key = decodeS3Key(record.s3.object.key);
    await confirmEntry(key);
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
