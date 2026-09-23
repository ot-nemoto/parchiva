import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import type { S3Client } from "@aws-sdk/client-s3";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import type { Manifest, ManifestEntry } from "../common/manifest";
import { createHandler } from "./handler";

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);

function makeEntry(
  id: string,
  overrides: Partial<ManifestEntry> = {},
): ManifestEntry {
  return {
    id,
    key: `objects/${id}.pdf`,
    title: `title-${id[0]}`,
    attributes: {},
    status: "confirmed",
    contentType: PDF_CONTENT_TYPE,
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

interface FakeOptions {
  /** PDF GetObject fails with a genuine error (not a 404) instead of returning a body. */
  pdfGetFails?: boolean;
  /** PDF GetObject fails with NoSuchKey, simulating a concurrent delete-pdf. */
  pdfMissing?: boolean;
  /**
   * Before the manifest write, another writer changes manifest.json (this
   * callback returns its new content), simulating an ETag-conflict retry.
   */
  concurrentWrite?: (manifest: Manifest) => Manifest;
  /** Fail every manifest write (to exercise updateManifest's retry exhaustion). */
  alwaysConflict?: boolean;
}

/** Fake S3Client covering manifest.json Get/Put and the PDF/thumbnail object Get/Put. */
function makeFakeS3(initial: Manifest, options: FakeOptions = {}) {
  let manifest = structuredClone(initial);
  let etagCounter = 0;
  let manifestWrites = 0;
  let usedConcurrentWrite = false;
  const putThumbnails: Array<{ key: string; contentType: string | undefined }> =
    [];

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      const name = command.constructor.name;
      if (name === "GetObjectCommand") {
        const key = command.input.Key as string;
        if (key.endsWith(".pdf")) {
          if (options.pdfMissing) {
            const error = new Error("The specified key does not exist.");
            error.name = "NoSuchKey";
            throw error;
          }
          if (options.pdfGetFails) {
            throw new Error("simulated S3 failure");
          }
          return { Body: Readable.from(Buffer.from("%PDF-1.4 fake")) };
        }
        // manifest.json
        const body = JSON.stringify(manifest);
        return {
          ETag: `etag-${etagCounter}`,
          Body: { transformToString: async () => body },
        };
      }
      if (name === "PutObjectCommand") {
        const key = command.input.Key as string;
        if (key.endsWith(".jpg")) {
          putThumbnails.push({
            key,
            contentType: command.input.ContentType as string | undefined,
          });
          return {};
        }
        // manifest.json
        if (
          options.concurrentWrite &&
          !usedConcurrentWrite &&
          manifestWrites === 0
        ) {
          usedConcurrentWrite = true;
          manifest = options.concurrentWrite(manifest);
          etagCounter++;
        }
        if (
          options.alwaysConflict ||
          command.input.IfMatch !== `etag-${etagCounter}`
        ) {
          const error = new Error("precondition failed");
          error.name = "PreconditionFailed";
          throw error;
        }
        manifest = JSON.parse(command.input.Body as string) as Manifest;
        etagCounter++;
        manifestWrites++;
        return {};
      }
      throw new Error(`unexpected S3 command ${name}`);
    },
  } as unknown as S3Client;

  return {
    s3,
    getManifest: () => manifest,
    manifestWrites: () => manifestWrites,
    putThumbnails,
  };
}

interface CloudFrontFakeOptions {
  /** CreateInvalidation fails (to exercise the "not caught, throws" behavior). */
  invalidationFails?: boolean;
}

/** Fake CloudFrontClient covering CreateInvalidation only. */
function makeFakeCloudFront(options: CloudFrontFakeOptions = {}) {
  const invalidations: Array<{ distributionId: string; paths: string[] }> = [];
  const cloudfront = {
    send: async (command: {
      constructor: { name: string };
      input: {
        DistributionId?: string;
        InvalidationBatch?: { Paths?: { Items?: string[] } };
      };
    }) => {
      if (command.constructor.name !== "CreateInvalidationCommand") {
        throw new Error(
          `unexpected CloudFront command ${command.constructor.name}`,
        );
      }
      if (options.invalidationFails) {
        throw new Error("simulated CloudFront failure");
      }
      invalidations.push({
        distributionId: command.input.DistributionId as string,
        paths: command.input.InvalidationBatch?.Paths?.Items ?? [],
      });
      return {};
    },
  } as unknown as CloudFrontClient;

  return { cloudfront, invalidations };
}

function makeHandler(
  fake: ReturnType<typeof makeFakeS3>,
  rasterize: (input: string, output: string) => Promise<void> = async (
    _input,
    output,
  ) => {
    await writeFile(output, Buffer.from("fake jpeg bytes"));
  },
  cloudfrontFake: ReturnType<typeof makeFakeCloudFront> = makeFakeCloudFront(),
) {
  return createHandler({
    s3: fake.s3,
    cloudfront: cloudfrontFake.cloudfront,
    bucket: "bucket",
    rasterize,
    getDistributionId: async () => "DIST123",
  });
}

function manifestOf(...items: ManifestEntry[]): Manifest {
  return { version: 1, items };
}

test("generates a thumbnail, uploads it as JPEG, and records thumbnailKey", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A), makeEntry(ID_B)));

  const result = await makeHandler(fake)({ id: ID_A });

  assert.deepEqual(result, { id: ID_A, status: "generated" });
  assert.deepEqual(fake.putThumbnails, [
    { key: `objects/${ID_A}-thumb.jpg`, contentType: "image/jpeg" },
  ]);
  const entry = fake.getManifest().items.find((item) => item.id === ID_A);
  assert.equal(entry?.thumbnailKey, `objects/${ID_A}-thumb.jpg`);
  // The other entry is untouched.
  const other = fake.getManifest().items.find((item) => item.id === ID_B);
  assert.equal(other?.thumbnailKey, undefined);
});

test("passes the downloaded PDF and a distinct output path to rasterize", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
  const calls: Array<{ input: string; output: string }> = [];

  await makeHandler(fake, async (input, output) => {
    calls.push({ input, output });
    await writeFile(output, Buffer.from("jpeg"));
  })({ id: ID_A });

  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].input, calls[0].output);
  assert.match(calls[0].input, /\.pdf$/);
});

test("an already-generated thumbnail is skipped without downloading/rasterizing again", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { thumbnailKey: `objects/${ID_A}-thumb.jpg` })),
  );
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "thumbnail already exists",
  });
  assert.equal(rasterizeCalled, false);
  assert.equal(fake.manifestWrites(), 0);
});

test("force: true regenerates an already-generated thumbnail and invalidates its CloudFront path", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { thumbnailKey: `objects/${ID_A}-thumb.jpg` })),
  );
  const cf = makeFakeCloudFront();

  const result = await makeHandler(
    fake,
    undefined,
    cf,
  )({
    id: ID_A,
    force: true,
  });

  assert.deepEqual(result, { id: ID_A, status: "generated" });
  assert.deepEqual(fake.putThumbnails, [
    { key: `objects/${ID_A}-thumb.jpg`, contentType: "image/jpeg" },
  ]);
  assert.deepEqual(cf.invalidations, [
    { distributionId: "DIST123", paths: [`/objects/${ID_A}-thumb.jpg`] },
  ]);
});

test("force: true on an entry with no existing thumbnail generates normally without invalidating (nothing was ever cached at that URL)", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
  const cf = makeFakeCloudFront();

  const result = await makeHandler(
    fake,
    undefined,
    cf,
  )({
    id: ID_A,
    force: true,
  });

  assert.deepEqual(result, { id: ID_A, status: "generated" });
  assert.deepEqual(cf.invalidations, []);
});

test("force is ignored unless it's exactly true", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { thumbnailKey: `objects/${ID_A}-thumb.jpg` })),
  );
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A, force: "true" });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "thumbnail already exists",
  });
  assert.equal(rasterizeCalled, false);
});

test("force: true still refuses a pending entry or a key mismatch (defense against a wrong manual invoke)", async () => {
  const pending = makeFakeS3(
    manifestOf(makeEntry(ID_A, { status: "pending" })),
  );
  const pendingResult = await makeHandler(pending)({ id: ID_A, force: true });
  assert.deepEqual(pendingResult, {
    id: ID_A,
    status: "skipped",
    reason: "pdf is not confirmed yet",
  });

  const mismatched = makeFakeS3(
    manifestOf(makeEntry(ID_A, { key: "objects/hand-edited.pdf" })),
  );
  const mismatchedResult = await makeHandler(mismatched)({
    id: ID_A,
    force: true,
  });
  assert.deepEqual(mismatchedResult, {
    id: ID_A,
    status: "skipped",
    reason: "manifest entry's key does not match its id",
  });
});

test("if the CloudFront invalidation fails, the handler throws (lands in the DLQ) even though the thumbnail was saved", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { thumbnailKey: `objects/${ID_A}-thumb.jpg` })),
  );
  const cf = makeFakeCloudFront({ invalidationFails: true });

  await assert.rejects(
    makeHandler(fake, undefined, cf)({ id: ID_A, force: true }),
  );

  // The overwrite itself already succeeded before the invalidation ran.
  assert.deepEqual(fake.putThumbnails, [
    { key: `objects/${ID_A}-thumb.jpg`, contentType: "image/jpeg" },
  ]);
});

test("an unknown id is skipped, not thrown (no-op invocations must not trigger Lambda retries/DLQ)", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_B)));
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "no such pdf",
  });
  assert.equal(rasterizeCalled, false);
});

test("a pending entry is skipped (its upload may still be in progress)", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A, { status: "pending" })));
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "pdf is not confirmed yet",
  });
  assert.equal(rasterizeCalled, false);
});

test("an entry whose key doesn't match objects/{id}.pdf is skipped (hand-edited manifest.json)", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { key: "objects/hand-edited.pdf" })),
  );
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "manifest entry's key does not match its id",
  });
  assert.equal(rasterizeCalled, false);
});

test("if downloading the PDF fails, nothing is uploaded and manifest.json is untouched", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)), { pdfGetFails: true });

  await assert.rejects(makeHandler(fake)({ id: ID_A }));

  assert.deepEqual(fake.putThumbnails, []);
  assert.equal(fake.manifestWrites(), 0);
});

test("if delete-pdf removes the PDF between the precheck and the download, it's skipped, not thrown (no-op invocations must not trigger Lambda retries/DLQ)", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)), { pdfMissing: true });
  let rasterizeCalled = false;

  const result = await makeHandler(fake, async () => {
    rasterizeCalled = true;
  })({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "pdf object no longer exists",
  });
  assert.equal(rasterizeCalled, false);
  assert.deepEqual(fake.putThumbnails, []);
  assert.equal(fake.manifestWrites(), 0);
});

test("if Ghostscript fails, nothing is uploaded and manifest.json is untouched", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

  await assert.rejects(
    makeHandler(fake, async () => {
      throw new Error("gs exited with code 1");
    })({ id: ID_A }),
  );

  assert.deepEqual(fake.putThumbnails, []);
  assert.equal(fake.manifestWrites(), 0);
});

test("other attributes and other entries are preserved when thumbnailKey is written", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, { attributes: { tags: ["a"], description: "d" } }),
      makeEntry(ID_B, { title: "untouched" }),
    ),
  );

  await makeHandler(fake)({ id: ID_A });

  const entryA = fake.getManifest().items.find((item) => item.id === ID_A);
  assert.deepEqual(entryA?.attributes, { tags: ["a"], description: "d" });
  const entryB = fake.getManifest().items.find((item) => item.id === ID_B);
  assert.equal(entryB?.title, "untouched");
});

test("a write conflict re-reads and retries against the latest manifest.json", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A), makeEntry(ID_B)), {
    concurrentWrite: (manifest) => ({
      ...manifest,
      items: [...manifest.items, makeEntry("c".repeat(32))],
    }),
  });

  const result = await makeHandler(fake)({ id: ID_A });

  assert.deepEqual(result, { id: ID_A, status: "generated" });
  assert.deepEqual(
    fake.getManifest().items.map((item) => item.id),
    [ID_A, ID_B, "c".repeat(32)],
  );
});

test("if the entry is deleted (e.g. by delete-pdf) while rasterizing, the write is skipped and the entry stays absent", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A), makeEntry(ID_B)), {
    concurrentWrite: (manifest) => ({
      ...manifest,
      items: manifest.items.filter((item) => item.id !== ID_A),
    }),
  });

  const result = await makeHandler(fake)({ id: ID_A });

  assert.deepEqual(result, {
    id: ID_A,
    status: "skipped",
    reason: "no such pdf",
  });
  assert.deepEqual(
    fake.getManifest().items.map((item) => item.id),
    [ID_B],
  );
});

test("persistent write conflicts end in a thrown error rather than a lost thumbnailKey", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)), {
    alwaysConflict: true,
  });

  await assert.rejects(makeHandler(fake)({ id: ID_A }));
});

for (const badId of [
  null,
  undefined,
  5,
  "",
  "not-hex",
  "A".repeat(32),
  "a".repeat(31),
]) {
  test(`a malformed id (${JSON.stringify(badId)}) is rejected`, async () => {
    const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

    await assert.rejects(makeHandler(fake)({ id: badId }));
  });
}
