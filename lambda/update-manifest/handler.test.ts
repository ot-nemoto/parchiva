import assert from "node:assert/strict";
import { test } from "node:test";
import type { LambdaClient } from "@aws-sdk/client-lambda";
import type { S3Client } from "@aws-sdk/client-s3";
import type { S3Event } from "aws-lambda";
import { PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import type { Manifest, ManifestEntry } from "../common/manifest";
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
    title: id,
    attributes: {},
    status: "pending",
    contentType: PDF_CONTENT_TYPE,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

interface FakeOptions {
  headFails?: boolean;
  invokeFails?: boolean;
}

function makeFakeS3(initial: Manifest, options: FakeOptions = {}) {
  let manifest = structuredClone(initial);
  let etagCounter = 0;
  const headCalls: string[] = [];

  const s3 = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      const name = command.constructor.name;
      if (name === "HeadObjectCommand") {
        headCalls.push(command.input.Key as string);
        if (options.headFails) {
          throw new Error("object not found");
        }
        return { ContentLength: 1234 };
      }
      if (name === "GetObjectCommand") {
        const body = JSON.stringify(manifest);
        return {
          ETag: `etag-${etagCounter}`,
          Body: { transformToString: async () => body },
        };
      }
      if (name === "PutObjectCommand") {
        manifest = JSON.parse(command.input.Body as string) as Manifest;
        etagCounter++;
        return {};
      }
      throw new Error(`unexpected S3 command ${name}`);
    },
  } as unknown as S3Client;

  return { s3, getManifest: () => manifest, headCalls };
}

function makeFakeLambda(options: FakeOptions = {}) {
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

function makeEvent(...keys: string[]): S3Event {
  return {
    Records: keys.map((key) => ({
      s3: { object: { key } },
    })),
  } as S3Event;
}

function makeHandler(
  fakeS3: ReturnType<typeof makeFakeS3>,
  fakeLambda: ReturnType<typeof makeFakeLambda>,
) {
  return createHandler({
    s3: fakeS3.s3,
    lambda: fakeLambda.lambda,
    bucket: "bucket",
    generateThumbnailFunctionName: FUNCTION_NAME,
  });
}

test("confirms a pending entry and invokes generate-thumbnail with its id", async () => {
  const fakeS3 = makeFakeS3({ version: 1, items: [makeEntry(ID_A)] });
  const fakeLambda = makeFakeLambda();

  await makeHandler(fakeS3, fakeLambda)(
    makeEvent(`objects/${ID_A}.pdf`),
    {} as never,
    () => {},
  );

  const entry = fakeS3.getManifest().items.find((item) => item.id === ID_A);
  assert.equal(entry?.status, "confirmed");
  assert.deepEqual(fakeLambda.invocations, [
    { functionName: FUNCTION_NAME, payload: { id: ID_A }, type: "Event" },
  ]);
});

test("an already-confirmed entry (redelivered S3 event) still triggers an invoke - generate-thumbnail's own idempotency handles it", async () => {
  const fakeS3 = makeFakeS3({
    version: 1,
    items: [makeEntry(ID_A, { status: "confirmed" })],
  });
  const fakeLambda = makeFakeLambda();

  await makeHandler(fakeS3, fakeLambda)(
    makeEvent(`objects/${ID_A}.pdf`),
    {} as never,
    () => {},
  );

  assert.deepEqual(fakeLambda.invocations, [
    { functionName: FUNCTION_NAME, payload: { id: ID_A }, type: "Event" },
  ]);
});

test("a record with no matching manifest entry fails confirmation and never invokes generate-thumbnail", async () => {
  const fakeS3 = makeFakeS3({ version: 1, items: [] });
  const fakeLambda = makeFakeLambda();

  await assert.rejects(async () => {
    await makeHandler(fakeS3, fakeLambda)(
      makeEvent(`objects/${ID_A}.pdf`),
      {} as never,
      () => {},
    );
  });

  assert.deepEqual(fakeLambda.invocations, []);
});

test("a HeadObject failure fails confirmation and never invokes generate-thumbnail", async () => {
  const fakeS3 = makeFakeS3(
    { version: 1, items: [makeEntry(ID_A)] },
    { headFails: true },
  );
  const fakeLambda = makeFakeLambda();

  await assert.rejects(async () => {
    await makeHandler(fakeS3, fakeLambda)(
      makeEvent(`objects/${ID_A}.pdf`),
      {} as never,
      () => {},
    );
  });

  assert.deepEqual(fakeLambda.invocations, []);
});

test("an invoke failure (e.g. throttling) doesn't fail the handler - confirmation already succeeded", async () => {
  const fakeS3 = makeFakeS3({ version: 1, items: [makeEntry(ID_A)] });
  const fakeLambda = makeFakeLambda({ invokeFails: true });

  // Must not throw.
  await makeHandler(fakeS3, fakeLambda)(
    makeEvent(`objects/${ID_A}.pdf`),
    {} as never,
    () => {},
  );

  assert.equal(
    fakeS3.getManifest().items.find((item) => item.id === ID_A)?.status,
    "confirmed",
  );
});

test("each record in a batch is confirmed and invoked independently, even if one record fails", async () => {
  const fakeS3 = makeFakeS3({ version: 1, items: [makeEntry(ID_B)] }); // ID_A missing on purpose
  const fakeLambda = makeFakeLambda();

  await assert.rejects(async () => {
    await makeHandler(fakeS3, fakeLambda)(
      makeEvent(`objects/${ID_A}.pdf`, `objects/${ID_B}.pdf`),
      {} as never,
      () => {},
    );
  });

  assert.equal(
    fakeS3.getManifest().items.find((item) => item.id === ID_B)?.status,
    "confirmed",
  );
  assert.deepEqual(fakeLambda.invocations, [
    { functionName: FUNCTION_NAME, payload: { id: ID_B }, type: "Event" },
  ]);
});
