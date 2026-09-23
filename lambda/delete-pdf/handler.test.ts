import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import type { S3Client } from "@aws-sdk/client-s3";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import type { Manifest, ManifestEntry } from "../common/manifest";
import { createHandler } from "./handler";

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const DISTRIBUTION_ID = "EDISTRIBUTION";

function makeEntry(
  id: string,
  overrides: Partial<ManifestEntry> = {},
): ManifestEntry {
  return {
    id,
    key: `objects/${id}.pdf`,
    title: id,
    attributes: {},
    status: "confirmed",
    contentType: PDF_CONTENT_TYPE,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

interface FakeOptions {
  failDelete?: boolean;
  failInvalidation?: boolean;
  /** Fail the manifest.json PUT this many times (non-conflict errors). */
  failManifestPuts?: number;
  /** From the second manifest read on, pretend this id was already removed by someone else. */
  removeIdAfterFirstRead?: string;
}

/** Fake S3/CloudFront clients recording every call in order, no real AWS calls. */
function makeFakes(initial: Manifest, options: FakeOptions = {}) {
  let manifest = structuredClone(initial);
  let etagCounter = 0;
  let reads = 0;
  let manifestPutFailures = options.failManifestPuts ?? 0;
  const calls: string[] = [];
  const deletedKeys: string[] = [];
  const invalidatedPaths: string[] = [];

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      const name = command.constructor.name;
      calls.push(name);
      if (name === "GetObjectCommand") {
        reads++;
        if (reads > 1 && options.removeIdAfterFirstRead) {
          manifest = {
            ...manifest,
            items: manifest.items.filter(
              (item) => item.id !== options.removeIdAfterFirstRead,
            ),
          };
        }
        const body = JSON.stringify(manifest);
        return {
          ETag: `etag-${etagCounter}`,
          Body: { transformToString: async () => body },
        };
      }
      if (name === "PutObjectCommand") {
        if (manifestPutFailures > 0) {
          manifestPutFailures--;
          throw new Error("manifest write failed");
        }
        manifest = JSON.parse(command.input.Body as string) as Manifest;
        etagCounter++;
        return {};
      }
      if (name === "DeleteObjectCommand") {
        if (options.failDelete) {
          throw new Error("delete failed");
        }
        deletedKeys.push(command.input.Key as string);
        return {};
      }
      throw new Error(`unexpected S3 command ${name}`);
    },
  } as unknown as S3Client;

  const cloudfront = {
    send: async (command: {
      constructor: { name: string };
      input: {
        DistributionId: string;
        InvalidationBatch: { Paths: { Items: string[] } };
      };
    }) => {
      calls.push(command.constructor.name);
      if (options.failInvalidation) {
        throw new Error("invalidation failed");
      }
      assert.equal(command.input.DistributionId, DISTRIBUTION_ID);
      invalidatedPaths.push(...command.input.InvalidationBatch.Paths.Items);
      return {};
    },
  } as unknown as CloudFrontClient;

  return {
    s3,
    cloudfront,
    calls,
    deletedKeys,
    invalidatedPaths,
    getManifest: () => manifest,
  };
}

function makeHandler(
  fakes: ReturnType<typeof makeFakes>,
  getDistributionId: () => Promise<string> = async () => DISTRIBUTION_ID,
) {
  return createHandler({
    s3: fakes.s3,
    cloudfront: fakes.cloudfront,
    bucket: "bucket",
    getDistributionId,
  });
}

function makeEvent(
  overrides: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    isBase64Encoded?: boolean;
    /** Send this x-amz-content-sha256 instead of the correct hash of the body. */
    sha256?: string | null;
  } = {},
): APIGatewayProxyEventV2 {
  const body = overrides.body ?? JSON.stringify({ id: ID_A });
  const bodyBytes = overrides.isBase64Encoded
    ? Buffer.from(body, "base64")
    : Buffer.from(body, "utf-8");
  const sha256 =
    overrides.sha256 === undefined
      ? createHash("sha256").update(bodyBytes).digest("hex")
      : overrides.sha256;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(sha256 === null ? {} : { "x-amz-content-sha256": sha256 }),
    ...overrides.headers,
  };
  return {
    headers,
    body,
    isBase64Encoded: overrides.isBase64Encoded ?? false,
    requestContext: { http: { method: overrides.method ?? "POST" } },
  } as unknown as APIGatewayProxyEventV2;
}

function parseBody(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { body: string }).body);
}

function twoEntries(): Manifest {
  return { version: 1, items: [makeEntry(ID_A), makeEntry(ID_B)] };
}

test("deletes the S3 object, invalidates its CloudFront path, then removes only that manifest entry, in that order", async () => {
  const fakes = makeFakes(twoEntries());

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 200);
  assert.deepEqual(parseBody(result), { id: ID_A });
  assert.deepEqual(fakes.deletedKeys, [`objects/${ID_A}.pdf`]);
  assert.deepEqual(fakes.invalidatedPaths, [`/objects/${ID_A}.pdf`]);
  assert.deepEqual(
    fakes.getManifest().items.map((item) => item.id),
    [ID_B],
  );
  assert.deepEqual(fakes.calls, [
    "GetObjectCommand", // initial read
    "DeleteObjectCommand",
    "CreateInvalidationCommand",
    "GetObjectCommand", // updateManifest's read
    "PutObjectCommand",
  ]);
});

test("also deletes the thumbnail and invalidates its path in the same call, when the entry has one", async () => {
  const fakes = makeFakes({
    version: 1,
    items: [
      makeEntry(ID_A, { thumbnailKey: `objects/${ID_A}-thumb.jpg` }),
      makeEntry(ID_B),
    ],
  });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 200);
  assert.deepEqual(fakes.deletedKeys, [
    `objects/${ID_A}.pdf`,
    `objects/${ID_A}-thumb.jpg`,
  ]);
  assert.deepEqual(fakes.invalidatedPaths, [
    `/objects/${ID_A}.pdf`,
    `/objects/${ID_A}-thumb.jpg`,
  ]);
  assert.equal(
    fakes.calls.filter((call) => call === "CreateInvalidationCommand").length,
    1,
    "both paths must be invalidated in a single call",
  );
});

test("an entry without a thumbnail deletes and invalidates only the PDF (no change from before thumbnails existed)", async () => {
  const fakes = makeFakes(twoEntries());

  await makeHandler(fakes)(makeEvent());

  assert.deepEqual(fakes.deletedKeys, [`objects/${ID_A}.pdf`]);
  assert.deepEqual(fakes.invalidatedPaths, [`/objects/${ID_A}.pdf`]);
});

test("accepts a content-type with parameters and a base64-encoded body", async () => {
  const fakes = makeFakes(twoEntries());
  const body = Buffer.from(JSON.stringify({ id: ID_A })).toString("base64");

  const result = await makeHandler(fakes)(
    makeEvent({
      body,
      isBase64Encoded: true,
      headers: { "content-type": "Application/JSON; charset=utf-8" },
    }),
  );

  assert.equal((result as { statusCode: number }).statusCode, 200);
});

test("an unknown id is a 404 and nothing is deleted", async () => {
  const fakes = makeFakes({ version: 1, items: [makeEntry(ID_B)] });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 404);
  assert.deepEqual(fakes.calls, ["GetObjectCommand"]);
});

test("a pending entry is a 409 and nothing is deleted (its upload may still be in flight)", async () => {
  const fakes = makeFakes({
    version: 1,
    items: [makeEntry(ID_A, { status: "pending" })],
  });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 409);
  assert.deepEqual(fakes.calls, ["GetObjectCommand"]);
  assert.equal(fakes.getManifest().items.length, 1);
});

for (const key of [
  "manifest.json",
  `objects/${ID_B}.pdf`, // another entry's object
  "objects/hand-edited.pdf",
]) {
  test(`an entry whose key (${key}) doesn't match objects/{id}.pdf is refused (409) and nothing is deleted`, async () => {
    const fakes = makeFakes({
      version: 1,
      items: [makeEntry(ID_A, { key }), makeEntry(ID_B)],
    });

    const result = await makeHandler(fakes)(makeEvent());

    assert.equal((result as { statusCode: number }).statusCode, 409);
    assert.deepEqual(fakes.calls, ["GetObjectCommand"]);
  });
}

test("if the S3 delete fails, nothing else happens and the entry stays for a retry", async () => {
  const fakes = makeFakes(twoEntries(), { failDelete: true });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 500);
  assert.deepEqual(fakes.invalidatedPaths, []);
  assert.equal(fakes.getManifest().items.length, 2);
});

test("if the invalidation fails, the entry stays; re-running the same delete then completes it", async () => {
  const failing = makeFakes(twoEntries(), { failInvalidation: true });
  const first = await makeHandler(failing)(makeEvent());
  assert.equal((first as { statusCode: number }).statusCode, 500);
  assert.deepEqual(failing.deletedKeys, [`objects/${ID_A}.pdf`]);
  assert.equal(failing.getManifest().items.length, 2);

  // Same manifest state, healthy invalidation: the object is already gone
  // from S3 (deleting it again is a no-op), and the retry finishes the job.
  const retry = makeFakes(failing.getManifest());
  const second = await makeHandler(retry)(makeEvent());
  assert.equal((second as { statusCode: number }).statusCode, 200);
  assert.deepEqual(
    retry.getManifest().items.map((item) => item.id),
    [ID_B],
  );
});

test("if the manifest write fails, S3 and CloudFront are already done but the entry stays for a retry", async () => {
  const fakes = makeFakes(twoEntries(), { failManifestPuts: 1 });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 500);
  assert.deepEqual(fakes.deletedKeys, [`objects/${ID_A}.pdf`]);
  assert.deepEqual(fakes.invalidatedPaths, [`/objects/${ID_A}.pdf`]);
  assert.equal(fakes.getManifest().items.length, 2);

  const retry = await makeHandler(fakes)(makeEvent());
  assert.equal((retry as { statusCode: number }).statusCode, 200);
  assert.deepEqual(
    fakes.getManifest().items.map((item) => item.id),
    [ID_B],
  );
});

test("a concurrent delete that already removed the entry is a success without a manifest write", async () => {
  const fakes = makeFakes(twoEntries(), { removeIdAfterFirstRead: ID_A });

  const result = await makeHandler(fakes)(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 200);
  assert.ok(
    !fakes.calls.includes("PutObjectCommand"),
    "nothing left to write once the entry is already gone",
  );
});

test("if the distribution id can't be resolved, nothing is deleted", async () => {
  const fakes = makeFakes(twoEntries());

  const result = await makeHandler(fakes, async () => {
    throw new Error("ssm unavailable");
  })(makeEvent());

  assert.equal((result as { statusCode: number }).statusCode, 500);
  assert.deepEqual(fakes.calls, ["GetObjectCommand"]);
});

for (const method of ["GET", "OPTIONS", "DELETE"]) {
  test(`${method} is rejected with 405`, async () => {
    const fakes = makeFakes(twoEntries());

    const result = await makeHandler(fakes)(makeEvent({ method }));

    assert.equal((result as { statusCode: number }).statusCode, 405);
    assert.deepEqual(fakes.calls, []);
  });
}

for (const contentType of ["text/plain", "application/x-www-form-urlencoded"]) {
  test(`content-type ${contentType} is rejected with 415`, async () => {
    const fakes = makeFakes(twoEntries());

    const result = await makeHandler(fakes)(
      makeEvent({ headers: { "content-type": contentType } }),
    );

    assert.equal((result as { statusCode: number }).statusCode, 415);
    assert.deepEqual(fakes.calls, []);
  });
}

test("a missing content-type is rejected with 415", async () => {
  const fakes = makeFakes(twoEntries());
  const event = makeEvent();
  delete event.headers["content-type"];

  const result = await makeHandler(fakes)(event);

  assert.equal((result as { statusCode: number }).statusCode, 415);
});

for (const [label, sha256] of [
  ["missing", null],
  ["wrong", "0".repeat(64)],
] as const) {
  test(`a ${label} x-amz-content-sha256 is rejected with 400`, async () => {
    const fakes = makeFakes(twoEntries());

    const result = await makeHandler(fakes)(makeEvent({ sha256 }));

    assert.equal((result as { statusCode: number }).statusCode, 400);
    assert.deepEqual(fakes.calls, []);
  });
}

for (const [label, body] of [
  ["invalid JSON", "not json"],
  ["a JSON body without an id", "{}"],
  ["a non-string id", JSON.stringify({ id: 123 })],
  ["a malformed id", JSON.stringify({ id: "objects/x.pdf" })],
  ["an uppercase id", JSON.stringify({ id: "A".repeat(32) })],
] as const) {
  test(`${label} is rejected with 400`, async () => {
    const fakes = makeFakes(twoEntries());

    const result = await makeHandler(fakes)(makeEvent({ body }));

    assert.equal((result as { statusCode: number }).statusCode, 400);
    assert.deepEqual(fakes.calls, []);
  });
}
