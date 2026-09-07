import { HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  getManifest,
  type ManifestEntry,
  updateManifest,
} from "../common/manifest";

// S3 only validates a presigned URL's signature/expiry when the PUT request
// *starts*, not when the streamed body finishes - so a slow upload of a
// large PDF (this system supports up to ~500MB) that starts just before the
// 15-minute presigned URL expiry (issue-upload-url's UPLOAD_URL_EXPIRES_IN_SECONDS)
// can still be writing to S3 well past that. This threshold must stay well
// above any realistic upload duration so cleanup-pending can't delete a
// pending entry while its object is still mid-upload (which would orphan
// the object once it lands, since update-manifest would then find no
// matching entry). 24h gives a wide margin without leaving abandoned
// entries around indefinitely.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

interface CleanupResult {
  confirmed: number;
  deleted: number;
}

type PlannedAction =
  | { kind: "confirm"; size: number | undefined }
  | { kind: "delete" };

/**
 * Self-heals or removes manifest.json entries stuck in "pending" for longer
 * than STALE_AFTER_MS: update-manifest's S3-event path should confirm
 * entries almost immediately, so a pending entry this old means either its
 * upload never happened (delete it) or update-manifest missed the event
 * (self-heal to confirmed). Invoked manually (`aws lambda invoke`); not on
 * a schedule.
 *
 * Takes `s3`/`bucket` as parameters (rather than reading module-level
 * globals) so the handler is directly testable against a fake S3Client.
 */
export function createHandler(s3: S3Client, bucket: string) {
  return async (): Promise<CleanupResult> => {
    const { manifest } = await getManifest(s3, bucket);
    const now = Date.now();

    const staleEntries = manifest.items.filter((item) => {
      if (item.status !== "pending") {
        return false;
      }
      const age = now - Date.parse(item.createdAt);
      // Treat an unparseable createdAt (NaN) as stale too, rather than
      // letting it silently and permanently dodge cleanup.
      return Number.isNaN(age) || age > STALE_AFTER_MS;
    });

    if (staleEntries.length === 0) {
      return { confirmed: 0, deleted: 0 };
    }

    const { actions, failures } = await planActions(s3, bucket, staleEntries);

    let confirmed = 0;
    let deleted = 0;

    try {
      await updateManifest(s3, bucket, (current) => {
        confirmed = 0;
        deleted = 0;
        let changed = false;

        current.items = current.items.filter((item) => {
          const planned = actions.get(item.id);
          // Re-check status: it may have been confirmed by update-manifest (or
          // already cleaned up by a concurrent run) since we planned actions.
          if (!planned || item.status !== "pending") {
            return true;
          }
          changed = true;
          if (planned.kind === "delete") {
            deleted += 1;
            return false;
          }
          item.status = "confirmed";
          item.size = planned.size;
          item.confirmedAt = new Date().toISOString();
          confirmed += 1;
          return true;
        });

        return changed;
      });
    } catch (error) {
      // Surface both this and any HeadObject failures together, rather than
      // losing one or the other, so a manual `aws lambda invoke` run
      // visibly reports everything that went wrong.
      throw new AggregateError(
        [error, ...failures],
        `manifest update failed (${failures.length} HeadObject check(s) also failed)`,
      );
    }

    if (failures.length > 0) {
      // Apply whatever actions we could determine (above), but still fail the
      // invocation so a manual `aws lambda invoke` run visibly reports that
      // some entries couldn't be checked, instead of silently under-reporting.
      throw new AggregateError(
        failures,
        `${failures.length}/${staleEntries.length} HeadObject check(s) failed`,
      );
    }

    return { confirmed, deleted };
  };
}

async function planActions(
  s3: S3Client,
  bucket: string,
  entries: ManifestEntry[],
): Promise<{
  actions: Map<string, PlannedAction>;
  failures: unknown[];
}> {
  const results = await Promise.allSettled(
    entries.map(async (entry) => ({
      id: entry.id,
      exists: await headObjectExists(s3, bucket, entry.key),
    })),
  );

  const actions = new Map<string, PlannedAction>();
  const failures: unknown[] = [];

  for (const result of results) {
    if (result.status === "rejected") {
      failures.push(result.reason);
      continue;
    }
    const { id, exists } = result.value;
    actions.set(
      id,
      exists.found
        ? { kind: "confirm", size: exists.size }
        : { kind: "delete" },
    );
  }

  return { actions, failures };
}

async function headObjectExists(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<{ found: boolean; size?: number }> {
  try {
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return { found: true, size: head.ContentLength };
  } catch (error) {
    if (isNotFound(error)) {
      return { found: false };
    }
    throw error;
  }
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
