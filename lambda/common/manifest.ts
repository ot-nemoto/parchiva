import {
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { MANIFEST_KEY, type PDF_CONTENT_TYPE } from "../../cdk/lib/config";

export interface ManifestEntry {
  id: string;
  key: string;
  title: string;
  attributes: Record<string, unknown>;
  status: "pending" | "confirmed";
  contentType: typeof PDF_CONTENT_TYPE;
  size?: number;
  createdAt: string;
  confirmedAt?: string;
  /** objects/{id}-thumb.jpg once generate-thumbnail has produced it; absent otherwise (see docs/pdf-thumbnail-design.md). */
  thumbnailKey?: string;
}

export interface Manifest {
  version: 1;
  items: ManifestEntry[];
}

const MAX_WRITE_ATTEMPTS = 5;

export function isPreconditionFailed(error: unknown): boolean {
  return error instanceof Error && error.name === "PreconditionFailed";
}

export async function getManifest(
  s3: S3Client,
  bucket: string,
): Promise<{ manifest: Manifest; etag: string }> {
  const result = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: MANIFEST_KEY }),
  );
  const body = await result.Body?.transformToString("utf-8");
  if (!body || !result.ETag) {
    throw new Error("manifest.json is missing a body or ETag");
  }
  return { manifest: JSON.parse(body) as Manifest, etag: result.ETag };
}

/**
 * Reads manifest.json, applies `mutate` to it, and writes it back with
 * optimistic locking (If-Match), retrying on ETag conflicts with a fresh
 * read each time. `mutate` returns `false` to signal "no change needed"
 * (e.g. already applied), which skips the write and returns immediately.
 */
export async function updateManifest(
  s3: S3Client,
  bucket: string,
  mutate: (manifest: Manifest) => boolean | undefined,
): Promise<void> {
  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    const { manifest, etag } = await getManifest(s3, bucket);
    const changed = mutate(manifest) !== false;
    if (!changed) {
      return;
    }

    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: MANIFEST_KEY,
          Body: JSON.stringify(manifest),
          ContentType: "application/json",
          IfMatch: etag,
        }),
      );
      return;
    } catch (error) {
      const isLastAttempt = attempt === MAX_WRITE_ATTEMPTS;
      if (!isPreconditionFailed(error) || isLastAttempt) {
        throw error;
      }
      // Someone else wrote manifest.json between our GET and PUT (ETag mismatch); retry with a fresh copy.
    }
  }
}
