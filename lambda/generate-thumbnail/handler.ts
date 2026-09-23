import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import {
  GetObjectCommand,
  type GetObjectCommandOutput,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { OBJECTS_PREFIX } from "../../cdk/lib/config";
import {
  getManifest,
  type ManifestEntry,
  updateManifest,
} from "../common/manifest";
import { parseEntryId } from "../common/validation";

const THUMBNAIL_CONTENT_TYPE = "image/jpeg";

export interface GenerateThumbnailDependencies {
  s3: S3Client;
  cloudfront: CloudFrontClient;
  bucket: string;
  /** Rasterizes page 1 of `inputPath` (a local PDF) to `outputPath` (a local JPEG). Wraps `/opt/bin/gs` in index.ts. */
  rasterize: (inputPath: string, outputPath: string) => Promise<void>;
  /** Reads the CloudFront distribution ID from SSM (see lambda/common/distribution.ts). Only called when `force` overwrites an existing thumbnail. */
  getDistributionId: () => Promise<string>;
}

interface GenerateThumbnailEvent {
  id: unknown;
  /** See docs/thumbnail-regenerate-design.md decision 4: bypasses the "already has a thumbnail" eligibility check. */
  force?: unknown;
}

interface GenerateThumbnailResult {
  id: string;
  status: "generated" | "skipped";
  reason?: string;
}

function thumbnailKeyFor(id: string): string {
  return `${OBJECTS_PREFIX}${id}-thumb.jpg`;
}

function pdfKeyFor(id: string): string {
  return `${OBJECTS_PREFIX}${id}.pdf`;
}

function isNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "NotFound" || error.name === "NoSuchKey") {
    return true;
  }
  const metadata = (error as { $metadata?: { httpStatusCode?: number } })
    .$metadata;
  return metadata?.httpStatusCode === 404;
}

/**
 * Whether `entry` is eligible to have its thumbnail (re)generated right now:
 * not still uploading, and its key matches what issue-upload-url would have
 * written (manifest.json is hand-editable - same defense as delete-pdf, see
 * docs/delete-pdf-design.md decision 4). Not already done is also required,
 * unless `force` (see docs/thumbnail-regenerate-design.md decision 4).
 */
function eligibility(
  entry: ManifestEntry | undefined,
  id: string,
  force: boolean,
): { ok: true } | { ok: false; reason: string } {
  if (!entry) {
    return { ok: false, reason: "no such pdf" };
  }
  if (entry.thumbnailKey && !force) {
    return { ok: false, reason: "thumbnail already exists" };
  }
  if (entry.status !== "confirmed") {
    return { ok: false, reason: "pdf is not confirmed yet" };
  }
  if (entry.key !== pdfKeyFor(id)) {
    return { ok: false, reason: "manifest entry's key does not match its id" };
  }
  return { ok: true };
}

/**
 * Generates a JPEG thumbnail of a confirmed PDF's first page and records it
 * in manifest.json (see docs/pdf-thumbnail-design.md). Every skip case below
 * (already has a thumbnail, not confirmed, id unknown, key mismatch) is a
 * normal return, not a throw: this is invoked asynchronously by
 * update-manifest (decision 2) after every confirm, including redeliveries,
 * so these are expected outcomes, not failures - throwing would trigger
 * Lambda's automatic retries and eventually the DLQ for no reason. Only a
 * genuine failure (Ghostscript, S3, a CloudFront invalidation, or a manifest
 * write that never succeeds) throws.
 *
 * `force: true` (see docs/thumbnail-regenerate-design.md) bypasses the
 * "already has a thumbnail" check, overwriting the same S3 key and
 * invalidating it in CloudFront afterward. update-metadata invokes this way
 * when a viewer clicks "サムネイルを再取得" in the edit form.
 *
 * Takes its S3 client and rasterizer as parameters (rather than module-level
 * globals) so the handler is directly testable against fakes.
 */
export function createHandler(deps: GenerateThumbnailDependencies) {
  return async (
    event: GenerateThumbnailEvent,
  ): Promise<GenerateThumbnailResult> => {
    const id = parseEntryId(event.id);
    const force = event.force === true;

    // Checked up front too (not just inside the final write's mutate below)
    // so a PDF that's already ineligible never pays for a download+rasterize
    // it's just going to discard.
    const { manifest: initial } = await getManifest(deps.s3, deps.bucket);
    const precheck = eligibility(
      initial.items.find((item) => item.id === id),
      id,
      force,
    );
    if (!precheck.ok) {
      console.log(`generate-thumbnail: skipping ${id}: ${precheck.reason}`);
      return { id, status: "skipped", reason: precheck.reason };
    }

    const workDir = await mkdtemp(join(tmpdir(), "thumb-"));
    try {
      const pdfPath = join(workDir, "input.pdf");
      const jpegPath = join(workDir, "output.jpg");

      let object: GetObjectCommandOutput;
      try {
        object = await deps.s3.send(
          new GetObjectCommand({ Bucket: deps.bucket, Key: pdfKeyFor(id) }),
        );
      } catch (error) {
        // A concurrent delete-pdf can remove the PDF between the precheck
        // above and this download (see docs/pdf-thumbnail-design.md decision
        // 9) - a benign race, not a genuine failure, so it's skipped like
        // the other ineligibility cases rather than thrown.
        if (isNotFound(error)) {
          const reason = "pdf object no longer exists";
          console.log(`generate-thumbnail: skipping ${id}: ${reason}`);
          return { id, status: "skipped", reason };
        }
        throw error;
      }
      if (!object.Body) {
        throw new Error(`objects/${id}.pdf has no body`);
      }
      await pipeline(
        // @ts-expect-error - Body is a Node.js Readable in the Lambda runtime.
        object.Body,
        createWriteStream(pdfPath),
      );

      await deps.rasterize(pdfPath, jpegPath);

      await deps.s3.send(
        new PutObjectCommand({
          Bucket: deps.bucket,
          Key: thumbnailKeyFor(id),
          Body: await readFile(jpegPath),
          ContentType: THUMBNAIL_CONTENT_TYPE,
        }),
      );

      let outcome: GenerateThumbnailResult | undefined;
      // Whether this write overwrote an already-set thumbnailKey (only
      // possible with force) - captured from the mutate that actually ran,
      // since a concurrent regeneration could change what "existing" means
      // between the precheck above and here (see docs/thumbnail-regenerate-
      // design.md decision 4).
      let overwroteExisting = false;
      await updateManifest(deps.s3, deps.bucket, (manifest) => {
        const entry = manifest.items.find((item) => item.id === id);
        // Re-checked here (not just in the precheck above): manifest.json may
        // have changed while the download/rasterize/upload above was running
        // (e.g. deleted via delete-pdf - see docs/pdf-thumbnail-design.md
        // decision 9). updateManifest re-runs this on every ETag conflict
        // against a fresh read, so this is always evaluated against current
        // data, however many retries it takes.
        const check = eligibility(entry, id, force);
        if (!check.ok) {
          outcome = { id, status: "skipped", reason: check.reason };
          return false;
        }
        overwroteExisting = Boolean(entry?.thumbnailKey);
        // biome-ignore lint/style/noNonNullAssertion: eligibility(check.ok) implies entry is defined
        entry!.thumbnailKey = thumbnailKeyFor(id);
        outcome = { id, status: "generated" };
        return true;
      });

      if (!outcome) {
        throw new Error("updateManifest returned without running the mutation");
      }
      if (outcome.status === "skipped") {
        console.log(`generate-thumbnail: skipping ${id}: ${outcome.reason}`);
      } else if (overwroteExisting) {
        // Overwriting the same S3 key doesn't refresh objects/*'s 365-day
        // cache (see docs/pdf-thumbnail-design.md decision 3) - only needed
        // here, not for a first-time generation, since that URL was never
        // servable (so never cacheable) before this write (docs/thumbnail-
        // regenerate-design.md decision 4). Not wrapped in try/catch: unlike
        // the benign races above, a failure here leaves a stale cached image
        // with no automatic retry, so it should throw (and land in the DLQ)
        // like delete-pdf treats the same call.
        await deps.cloudfront.send(
          new CreateInvalidationCommand({
            DistributionId: await deps.getDistributionId(),
            InvalidationBatch: {
              CallerReference: `${id}-${Date.now()}`,
              Paths: { Quantity: 1, Items: [`/${thumbnailKeyFor(id)}`] },
            },
          }),
        );
      }
      return outcome;
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  };
}
