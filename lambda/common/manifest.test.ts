import assert from "node:assert/strict";
import { test } from "node:test";
import type { S3Client } from "@aws-sdk/client-s3";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import { type ManifestEntry, updateManifest } from "./manifest";

function makeEntry(id: string): ManifestEntry {
  return {
    id,
    key: `objects/${id}.pdf`,
    title: id,
    attributes: {},
    status: "pending",
    contentType: PDF_CONTENT_TYPE,
    createdAt: new Date(0).toISOString(),
  };
}

interface FakeManifestState {
  version: 1;
  items: unknown[];
  etag: string;
}

/**
 * A minimal fake S3Client: just enough of `.send()` to drive GetObject/PutObject
 * against an in-memory manifest, including If-Match/ETag semantics, without
 * making real AWS calls.
 *
 * `onGet` is invoked after each GetObjectCommand and can mutate `state`
 * directly, simulating a concurrent writer landing between our GET and PUT.
 */
function makeFakeS3(
  initial: FakeManifestState,
  onGet?: (getCount: number) => void,
) {
  const state = { ...initial };
  let etagCounter = 0;
  let getCount = 0;
  const putCalls: Record<string, unknown>[] = [];

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      if (command.constructor.name === "GetObjectCommand") {
        getCount += 1;
        // Snapshot before onGet runs, so a concurrent write it simulates
        // lands strictly *after* this read, matching a real race.
        const body = JSON.stringify({
          version: state.version,
          items: state.items,
        });
        const etag = state.etag;
        onGet?.(getCount);
        return {
          ETag: etag,
          Body: { transformToString: async () => body },
        };
      }
      if (command.constructor.name === "PutObjectCommand") {
        putCalls.push(command.input);
        if (command.input.IfMatch !== state.etag) {
          const error = new Error(
            "At least one of the pre-conditions you specified did not hold",
          );
          error.name = "PreconditionFailed";
          throw error;
        }
        const body = JSON.parse(command.input.Body as string) as {
          version: 1;
          items: unknown[];
        };
        etagCounter += 1;
        state.version = body.version;
        state.items = body.items;
        state.etag = `etag-${etagCounter}`;
        return {};
      }
      throw new Error(`unexpected command ${command.constructor.name}`);
    },
  };

  return {
    s3: s3 as unknown as S3Client,
    state,
    getPutCalls: () => putCalls,
    getCount: () => getCount,
  };
}

test("updateManifest writes the mutated manifest with the current ETag", async () => {
  const { s3, state, getPutCalls } = makeFakeS3({
    version: 1,
    items: [],
    etag: "etag-0",
  });

  await updateManifest(s3, "test-bucket", (manifest) => {
    manifest.items.push(makeEntry("a"));
  });

  assert.deepEqual(state.items, [makeEntry("a")]);
  assert.equal(getPutCalls().length, 1);
});

test("updateManifest retries on a 412 conflict with a freshly-read manifest", async () => {
  const { s3, state, getPutCalls, getCount } = makeFakeS3(
    { version: 1, items: [], etag: "etag-0" },
    (getCount) => {
      if (getCount === 1) {
        // A concurrent writer commits between our first GET and PUT, so that PUT's IfMatch goes stale.
        state.etag = "etag-from-someone-else";
      }
    },
  );

  await updateManifest(s3, "test-bucket", (manifest) => {
    manifest.items.push(makeEntry("b"));
  });

  assert.equal(getCount(), 2, "expected a retry after the conflicting write");
  assert.equal(
    state.items.length,
    1,
    "the entry should only be applied once, not duplicated",
  );
  assert.equal(
    getPutCalls().length,
    2,
    "the first PUT should have failed with 412 and been retried",
  );
});

test("updateManifest skips the write entirely when mutate returns false", async () => {
  const { s3, getPutCalls } = makeFakeS3({
    version: 1,
    items: [{ id: "already-there" }],
    etag: "etag-0",
  });

  await updateManifest(s3, "test-bucket", () => false);

  assert.equal(
    getPutCalls().length,
    0,
    "no-op mutations must not write manifest.json at all",
  );
});
