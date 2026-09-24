import assert from "node:assert/strict";
import { test } from "node:test";
import type { LambdaClient } from "@aws-sdk/client-lambda";
import type { S3Client } from "@aws-sdk/client-s3";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import type { Manifest, ManifestEntry } from "../common/manifest";
import { makeJsonPostEvent } from "../common/test-support";
import { createHandler } from "./handler";

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const FUNCTION_NAME = "pdf-archive-generate-thumbnail";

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
  /**
   * Before each of the first N manifest writes, another writer changes
   * manifest.json (this callback returns its new content), so our write loses
   * the ETag race (PreconditionFailed) and updateManifest re-reads and retries.
   */
  concurrentWrites?: Array<(manifest: Manifest) => Manifest>;
}

/** Fake S3Client for manifest.json Get/Put with real ETag conflict semantics, no real AWS calls. */
function makeFakeS3(initial: Manifest, options: FakeOptions = {}) {
  let manifest = structuredClone(initial);
  let etagCounter = 0;
  let putCount = 0;
  let writeAttempts = 0;

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      const name = command.constructor.name;
      if (name === "GetObjectCommand") {
        const body = JSON.stringify(manifest);
        return {
          ETag: `etag-${etagCounter}`,
          Body: { transformToString: async () => body },
        };
      }
      if (name === "PutObjectCommand") {
        const concurrent = options.concurrentWrites?.[writeAttempts];
        writeAttempts++;
        if (concurrent) {
          manifest = concurrent(manifest);
          etagCounter++;
        }
        if (command.input.IfMatch !== `etag-${etagCounter}`) {
          const error = new Error("precondition failed");
          error.name = "PreconditionFailed";
          throw error;
        }
        manifest = JSON.parse(command.input.Body as string) as Manifest;
        etagCounter++;
        putCount++;
        return {};
      }
      throw new Error(`unexpected S3 command ${name}`);
    },
  } as unknown as S3Client;

  return { s3, getManifest: () => manifest, putCount: () => putCount };
}

interface LambdaFakeOptions {
  invokeFails?: boolean;
}

function makeFakeLambda(options: LambdaFakeOptions = {}) {
  const invocations: Array<{
    functionName: string;
    payload: unknown;
    type: string;
  }> = [];
  const lambda = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      if (command.constructor.name !== "InvokeCommand") {
        throw new Error(
          `unexpected Lambda command ${command.constructor.name}`,
        );
      }
      if (options.invokeFails) {
        throw new Error("invoke throttled");
      }
      invocations.push({
        functionName: command.input.FunctionName as string,
        payload: JSON.parse(command.input.Payload as string),
        type: command.input.InvocationType as string,
      });
      return {};
    },
  } as unknown as LambdaClient;
  return { lambda, invocations };
}

function makeHandler(
  fake: ReturnType<typeof makeFakeS3>,
  fakeLambda: ReturnType<typeof makeFakeLambda> = makeFakeLambda(),
) {
  return createHandler({
    s3: fake.s3,
    lambda: fakeLambda.lambda,
    bucket: "bucket",
    generateThumbnailFunctionName: FUNCTION_NAME,
  });
}

type Result = { statusCode: number; body: string };

function bodyOf(result: unknown): Record<string, unknown> {
  return JSON.parse((result as Result).body);
}

function statusOf(result: unknown): number {
  return (result as Result).statusCode;
}

function manifestOf(...items: ManifestEntry[]): Manifest {
  return { version: 1, items };
}

function entryA(fake: ReturnType<typeof makeFakeS3>): ManifestEntry {
  const entry = fake.getManifest().items.find((item) => item.id === ID_A);
  assert.ok(entry);
  return entry;
}

test("replaces the title, tags and description, and reports the stored values", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, {
        title: "old",
        attributes: { tags: ["x"], description: "old description" },
      }),
      makeEntry(ID_B),
    ),
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({
      id: ID_A,
      title: "new",
      tags: ["a", "b"],
      description: "new description",
    }),
  );

  assert.equal(statusOf(result), 200);
  assert.deepEqual(bodyOf(result), {
    id: ID_A,
    title: "new",
    tags: ["a", "b"],
    description: "new description",
  });
  assert.equal(entryA(fake).title, "new");
  assert.deepEqual(entryA(fake).attributes, {
    tags: ["a", "b"],
    description: "new description",
  });
  assert.equal(fake.putCount(), 1);
});

test("fields that are omitted stay unchanged", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, {
        title: "old",
        attributes: { tags: ["x"], description: "keep me" },
      }),
    ),
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 200);
  assert.deepEqual(bodyOf(result), {
    id: ID_A,
    title: "new",
    tags: ["x"],
    description: "keep me",
  });
  assert.deepEqual(entryA(fake).attributes, {
    tags: ["x"],
    description: "keep me",
  });
});

test("an empty tags array / description removes the attribute key entirely", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, { attributes: { tags: ["x"], description: "d" } }),
    ),
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, tags: [], description: "  " }),
  );

  assert.equal(statusOf(result), 200);
  assert.deepEqual(bodyOf(result), {
    id: ID_A,
    title: "title-a",
    tags: [],
    description: "",
  });
  assert.deepEqual(entryA(fake).attributes, {});
});

test("other attributes (category, publishedDate, hand-added keys) and other entries are preserved", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, {
        attributes: {
          category: "経理",
          publishedDate: "2026-09-01",
          custom: { nested: true },
          tags: ["x"],
        },
      }),
      makeEntry(ID_B, { title: "untouched", attributes: { tags: ["y"] } }),
    ),
  );

  await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new", tags: ["z"] }),
  );

  assert.deepEqual(entryA(fake).attributes, {
    category: "経理",
    publishedDate: "2026-09-01",
    custom: { nested: true },
    tags: ["z"],
  });
  const other = fake.getManifest().items.find((item) => item.id === ID_B);
  assert.equal(other?.title, "untouched");
  assert.deepEqual(other?.attributes, { tags: ["y"] });
});

test("values are normalized: trimmed, empty tags dropped, duplicate tags removed", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

  const result = await makeHandler(fake)(
    makeJsonPostEvent({
      id: ID_A,
      title: "  spaced  ",
      tags: [" a ", "", "b", "a", "  "],
      description: "  text  ",
    }),
  );

  assert.deepEqual(bodyOf(result), {
    id: ID_A,
    title: "spaced",
    tags: ["a", "b"],
    description: "text",
  });
});

test("keys other than title/tags/description (status, key, ...) are ignored", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

  await makeHandler(fake)(
    makeJsonPostEvent({
      id: ID_A,
      title: "new",
      status: "pending",
      key: "objects/other.pdf",
      contentType: "text/plain",
    }),
  );

  assert.equal(entryA(fake).status, "confirmed");
  assert.equal(entryA(fake).key, `objects/${ID_A}.pdf`);
  assert.equal(entryA(fake).contentType, PDF_CONTENT_TYPE);
});

test("saving values identical to the stored ones succeeds without rewriting manifest.json", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, {
        title: "same",
        attributes: { tags: ["a"], description: "d" },
      }),
    ),
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({
      id: ID_A,
      title: "same",
      tags: ["a"],
      description: "d",
    }),
  );

  assert.equal(statusOf(result), 200);
  assert.equal(fake.putCount(), 0);
});

test("removing an attribute that isn't there is a no-op without a write", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, tags: [], description: "" }),
  );

  assert.equal(statusOf(result), 200);
  assert.equal(fake.putCount(), 0);
});

test("an entry whose hand-edited attributes isn't an object gets a fresh attributes object", async () => {
  const fake = makeFakeS3(
    manifestOf(
      makeEntry(ID_A, {
        attributes: null as unknown as Record<string, unknown>,
      }),
    ),
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, tags: ["a"] }),
  );

  assert.equal(statusOf(result), 200);
  assert.deepEqual(entryA(fake).attributes, { tags: ["a"] });
});

for (const attributes of [[], "text", 5, ["tags"]]) {
  test(`attributes that isn't an object (${JSON.stringify(attributes)}) is never overwritten: setting a key is a 409, other updates still work`, async () => {
    const fake = makeFakeS3(
      manifestOf(
        makeEntry(ID_A, {
          attributes: attributes as unknown as Record<string, unknown>,
        }),
      ),
    );
    const handler = makeHandler(fake);

    const conflict = await handler(
      makeJsonPostEvent({ id: ID_A, tags: ["a"] }),
    );
    assert.equal(statusOf(conflict), 409);
    assert.equal(fake.putCount(), 0);

    const titleOnly = await handler(
      makeJsonPostEvent({ id: ID_A, title: "new title" }),
    );
    assert.equal(statusOf(titleOnly), 200);
    assert.equal(entryA(fake).title, "new title");
    assert.deepEqual(entryA(fake).attributes, attributes);

    // Removing an attribute that can't be there is a harmless no-op.
    const removal = await handler(makeJsonPostEvent({ id: ID_A, tags: [] }));
    assert.equal(statusOf(removal), 200);
    assert.deepEqual(entryA(fake).attributes, attributes);
  });
}

test("an unknown id is a 404 and nothing is written", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_B)));

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 404);
  assert.equal(bodyOf(result).message, "no such pdf");
  assert.equal(fake.putCount(), 0);
});

test("a pending entry is a 409 and nothing is written", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A, { status: "pending" })));

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 409);
  assert.equal(fake.putCount(), 0);
  assert.equal(entryA(fake).title, "title-a");
});

for (const [label, payload] of [
  ["no updatable field", { id: ID_A }],
  ["only unrelated keys", { id: ID_A, status: "pending" }],
  ["a missing id", { title: "x" }],
  ["a malformed id", { id: "objects/x.pdf", title: "x" }],
  ["a whitespace-only title", { id: ID_A, title: "   " }],
  ["a null title", { id: ID_A, title: null }],
  ["a non-string title", { id: ID_A, title: 5 }],
  ["a too-long title", { id: ID_A, title: "x".repeat(201) }],
  ["null tags", { id: ID_A, tags: null }],
  ["non-array tags", { id: ID_A, tags: "a,b" }],
  ["a non-string tag", { id: ID_A, tags: ["a", 5] }],
  ["a too-long tag", { id: ID_A, tags: ["x".repeat(51)] }],
  [
    "too many tags",
    { id: ID_A, tags: Array.from({ length: 51 }, (_, i) => `t${i}`) },
  ],
  ["a null description", { id: ID_A, description: null }],
  ["a non-string description", { id: ID_A, description: 5 }],
  ["a too-long description", { id: ID_A, description: "x".repeat(2001) }],
] as const) {
  test(`${label} is rejected with 400 and nothing is written`, async () => {
    const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));

    const result = await makeHandler(fake)(makeJsonPostEvent(payload));

    assert.equal(statusOf(result), 400);
    assert.equal(fake.putCount(), 0);
  });
}

test("limits are inclusive: a 200-char title, 50-char tag, 50 tags and 2000-char description are accepted", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
  const tags = Array.from({ length: 50 }, (_, i) => `${i}`.padStart(50, "t"));

  const result = await makeHandler(fake)(
    makeJsonPostEvent({
      id: ID_A,
      title: "x".repeat(200),
      tags,
      description: "d".repeat(2000),
    }),
  );

  assert.equal(statusOf(result), 200);
});

test("a write conflict re-reads and retries, keeping the other writer's changes (e.g. a new upload)", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)), {
    concurrentWrites: [
      (manifest) => ({
        ...manifest,
        items: [...manifest.items, makeEntry(ID_B, { status: "pending" })],
      }),
    ],
  });

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 200);
  assert.equal(entryA(fake).title, "new");
  assert.deepEqual(
    fake.getManifest().items.map((item) => item.id),
    [ID_A, ID_B],
  );
});

test("the response reflects the last attempt: a concurrent edit to an untouched field is reported as stored", async () => {
  const fake = makeFakeS3(
    manifestOf(makeEntry(ID_A, { attributes: { description: "before" } })),
    {
      concurrentWrites: [
        (manifest) => ({
          ...manifest,
          items: manifest.items.map((item) =>
            item.id === ID_A
              ? { ...item, attributes: { description: "edited elsewhere" } }
              : item,
          ),
        }),
      ],
    },
  );

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 200);
  assert.equal(bodyOf(result).description, "edited elsewhere");
  assert.deepEqual(entryA(fake).attributes, {
    description: "edited elsewhere",
  });
});

test("if the entry is deleted while the write is retried, the result is a 404", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A), makeEntry(ID_B)), {
    concurrentWrites: [
      (manifest) => ({
        ...manifest,
        items: manifest.items.filter((item) => item.id !== ID_A),
      }),
    ],
  });

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 404);
  assert.deepEqual(
    fake.getManifest().items.map((item) => item.id),
    [ID_B],
  );
});

test("persistent write conflicts end in a 500 rather than a lost update", async () => {
  const conflict = (manifest: Manifest) => manifest;
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)), {
    concurrentWrites: Array.from({ length: 10 }, () => conflict),
  });

  const result = await makeHandler(fake)(
    makeJsonPostEvent({ id: ID_A, title: "new" }),
  );

  assert.equal(statusOf(result), 500);
  assert.equal(entryA(fake).title, "title-a");
});

test("regenerateThumbnail: true alone invokes generate-thumbnail with force, without changing title/tags/description", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A, { title: "unchanged" })));
  const fakeLambda = makeFakeLambda();

  const result = await makeHandler(
    fake,
    fakeLambda,
  )(makeJsonPostEvent({ id: ID_A, regenerateThumbnail: true }));

  assert.equal(statusOf(result), 200);
  assert.equal(bodyOf(result).title, "unchanged");
  assert.equal(fake.putCount(), 0);
  assert.deepEqual(fakeLambda.invocations, [
    {
      functionName: FUNCTION_NAME,
      payload: { id: ID_A, force: true },
      type: "Event",
    },
  ]);
});

test("regenerateThumbnail: true combined with a title change applies both", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A, { title: "old" })));
  const fakeLambda = makeFakeLambda();

  const result = await makeHandler(
    fake,
    fakeLambda,
  )(makeJsonPostEvent({ id: ID_A, title: "new", regenerateThumbnail: true }));

  assert.equal(statusOf(result), 200);
  assert.equal(entryA(fake).title, "new");
  assert.deepEqual(fakeLambda.invocations, [
    {
      functionName: FUNCTION_NAME,
      payload: { id: ID_A, force: true },
      type: "Event",
    },
  ]);
});

for (const value of [false, "true", 1, null]) {
  test(`regenerateThumbnail: ${JSON.stringify(value)} is rejected with 400 and nothing is invoked`, async () => {
    const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
    const fakeLambda = makeFakeLambda();

    const result = await makeHandler(
      fake,
      fakeLambda,
    )(makeJsonPostEvent({ id: ID_A, regenerateThumbnail: value }));

    assert.equal(statusOf(result), 400);
    assert.equal(fake.putCount(), 0);
    assert.deepEqual(fakeLambda.invocations, []);
  });
}

test("an unknown id never invokes generate-thumbnail even with regenerateThumbnail: true", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_B)));
  const fakeLambda = makeFakeLambda();

  const result = await makeHandler(
    fake,
    fakeLambda,
  )(makeJsonPostEvent({ id: ID_A, regenerateThumbnail: true }));

  assert.equal(statusOf(result), 404);
  assert.deepEqual(fakeLambda.invocations, []);
});

test("a pending entry never invokes generate-thumbnail even with regenerateThumbnail: true", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A, { status: "pending" })));
  const fakeLambda = makeFakeLambda();

  const result = await makeHandler(
    fake,
    fakeLambda,
  )(makeJsonPostEvent({ id: ID_A, regenerateThumbnail: true }));

  assert.equal(statusOf(result), 409);
  assert.deepEqual(fakeLambda.invocations, []);
});

test("an invoke failure (e.g. throttling) doesn't fail the request - the metadata update already succeeded", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
  const fakeLambda = makeFakeLambda({ invokeFails: true });

  const result = await makeHandler(
    fake,
    fakeLambda,
  )(makeJsonPostEvent({ id: ID_A, regenerateThumbnail: true }));

  assert.equal(statusOf(result), 200);
});

test("requests failing the shared JSON POST checks are rejected before the manifest is touched", async () => {
  const fake = makeFakeS3(manifestOf(makeEntry(ID_A)));
  const handler = makeHandler(fake);
  const payload = { id: ID_A, title: "new" };

  assert.equal(
    statusOf(await handler(makeJsonPostEvent(payload, { method: "OPTIONS" }))),
    405,
  );
  assert.equal(
    statusOf(
      await handler(
        makeJsonPostEvent(payload, {
          headers: { "content-type": "text/plain" },
        }),
      ),
    ),
    415,
  );
  assert.equal(
    statusOf(await handler(makeJsonPostEvent(payload, { sha256: null }))),
    400,
  );
  assert.equal(fake.putCount(), 0);
});
