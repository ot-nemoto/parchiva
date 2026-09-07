import assert from "node:assert/strict";
import { test } from "node:test";
import type { S3Client } from "@aws-sdk/client-s3";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import type { Manifest, ManifestEntry } from "../common/manifest";
import { createHandler } from "./handler";

const HOUR_MS = 60 * 60 * 1000;
const STALE_CREATED_AT = new Date(Date.now() - 25 * HOUR_MS).toISOString();
const FRESH_CREATED_AT = new Date().toISOString();

function makeEntry(
  id: string,
  overrides: Partial<ManifestEntry> = {},
): ManifestEntry {
  return {
    id,
    key: `objects/${id}.pdf`,
    title: id,
    attributes: {},
    status: "pending",
    contentType: PDF_CONTENT_TYPE,
    createdAt: STALE_CREATED_AT,
    ...overrides,
  };
}

type HeadOutcome =
  | { found: true; size: number }
  | { found: false }
  | { error: Error };

/** Fake S3Client covering Get/Put (manifest.json) and HeadObject (per-key outcomes), no real AWS calls. */
function makeFakeS3(
  initialManifest: Manifest,
  headOutcomes: Record<string, HeadOutcome>,
  options: { alwaysConflictOnPut?: boolean } = {},
) {
  let manifest = initialManifest;
  let etag = "etag-0";
  let etagCounter = 0;
  const putCalls: Record<string, unknown>[] = [];

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      if (command.constructor.name === "GetObjectCommand") {
        const body = JSON.stringify(manifest);
        return { ETag: etag, Body: { transformToString: async () => body } };
      }
      if (command.constructor.name === "PutObjectCommand") {
        putCalls.push(command.input);
        if (options.alwaysConflictOnPut || command.input.IfMatch !== etag) {
          const error = new Error("precondition failed");
          error.name = "PreconditionFailed";
          throw error;
        }
        manifest = JSON.parse(command.input.Body as string) as Manifest;
        etagCounter += 1;
        etag = `etag-${etagCounter}`;
        return {};
      }
      if (command.constructor.name === "HeadObjectCommand") {
        const key = command.input.Key as string;
        const outcome = headOutcomes[key];
        if (!outcome) {
          throw new Error(`no HeadObject stub configured for ${key}`);
        }
        if ("error" in outcome) {
          throw outcome.error;
        }
        if (!outcome.found) {
          const error = new Error("not found");
          error.name = "NotFound";
          throw error;
        }
        return { ContentLength: outcome.size };
      }
      throw new Error(`unexpected command ${command.constructor.name}`);
    },
  };

  return {
    s3: s3 as unknown as S3Client,
    getManifest: () => manifest,
    getPutCalls: () => putCalls,
  };
}

test("no stale pending entries: no-op, no manifest write", async () => {
  const { s3, getPutCalls } = makeFakeS3(
    {
      version: 1,
      items: [makeEntry("fresh", { createdAt: FRESH_CREATED_AT })],
    },
    {},
  );

  const result = await createHandler(s3, "test-bucket")();

  assert.deepEqual(result, { confirmed: 0, deleted: 0 });
  assert.equal(getPutCalls().length, 0);
});

test("stale pending entry whose object exists is self-healed to confirmed", async () => {
  const { s3, getManifest } = makeFakeS3(
    { version: 1, items: [makeEntry("a")] },
    { "objects/a.pdf": { found: true, size: 1234 } },
  );

  const result = await createHandler(s3, "test-bucket")();

  assert.deepEqual(result, { confirmed: 1, deleted: 0 });
  const [entry] = getManifest().items;
  assert.equal(entry.status, "confirmed");
  assert.equal(entry.size, 1234);
  assert.ok(entry.confirmedAt);
});

test("stale pending entry whose object is missing is deleted", async () => {
  const { s3, getManifest } = makeFakeS3(
    { version: 1, items: [makeEntry("b")] },
    { "objects/b.pdf": { found: false } },
  );

  const result = await createHandler(s3, "test-bucket")();

  assert.deepEqual(result, { confirmed: 0, deleted: 1 });
  assert.deepEqual(getManifest().items, []);
});

test("a fresh pending entry is left untouched even alongside stale ones", async () => {
  const fresh = makeEntry("fresh", { createdAt: FRESH_CREATED_AT });
  const { s3, getManifest } = makeFakeS3(
    { version: 1, items: [makeEntry("c"), fresh] },
    { "objects/c.pdf": { found: false } },
  );

  const result = await createHandler(s3, "test-bucket")();

  assert.deepEqual(result, { confirmed: 0, deleted: 1 });
  assert.deepEqual(getManifest().items, [fresh]);
});

test("a HeadObject failure for one entry doesn't block others, but the invocation still throws", async () => {
  const { s3, getManifest } = makeFakeS3(
    { version: 1, items: [makeEntry("ok"), makeEntry("broken")] },
    {
      "objects/ok.pdf": { found: true, size: 10 },
      "objects/broken.pdf": {
        error: Object.assign(new Error("access denied"), {
          name: "AccessDenied",
        }),
      },
    },
  );

  await assert.rejects(() => createHandler(s3, "test-bucket")());

  const okEntry = getManifest().items.find((item) => item.id === "ok");
  assert.equal(
    okEntry?.status,
    "confirmed",
    "the entry whose HeadObject succeeded should still be applied",
  );
  const brokenEntry = getManifest().items.find((item) => item.id === "broken");
  assert.equal(
    brokenEntry?.status,
    "pending",
    "the entry whose HeadObject failed should be left untouched",
  );
});

test("an entry with an unparseable createdAt is treated as stale rather than permanently exempt", async () => {
  const { s3, getManifest } = makeFakeS3(
    {
      version: 1,
      items: [makeEntry("bad-date", { createdAt: "not-a-real-date" })],
    },
    { "objects/bad-date.pdf": { found: false } },
  );

  const result = await createHandler(s3, "test-bucket")();

  assert.deepEqual(result, { confirmed: 0, deleted: 1 });
  assert.deepEqual(getManifest().items, []);
});

test("a manifest write failure and HeadObject failures are both surfaced together", async () => {
  const { s3 } = makeFakeS3(
    { version: 1, items: [makeEntry("ok"), makeEntry("broken")] },
    {
      "objects/ok.pdf": { found: true, size: 10 },
      "objects/broken.pdf": {
        error: Object.assign(new Error("access denied"), {
          name: "AccessDenied",
        }),
      },
    },
    { alwaysConflictOnPut: true },
  );

  await assert.rejects(
    () => createHandler(s3, "test-bucket")(),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      // One error from updateManifest exhausting its retries, plus the HeadObject failure.
      assert.equal(error.errors.length, 2);
      return true;
    },
  );
});
