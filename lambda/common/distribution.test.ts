import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import type { SSMClient } from "@aws-sdk/client-ssm";
import { getDistributionId, invalidateCloudFrontPaths } from "./distribution";

function makeFakeSsm(value: string | undefined) {
  return {
    send: async (command: { input: Record<string, unknown> }) => {
      assert.equal(command.input.Name, "/pdf-archive/distribution-id");
      return { Parameter: value === undefined ? undefined : { Value: value } };
    },
  } as unknown as SSMClient;
}

test("returns the parameter's value", async () => {
  const ssm = makeFakeSsm("E1234567890");

  const id = await getDistributionId(ssm, "/pdf-archive/distribution-id");

  assert.equal(id, "E1234567890");
});

test("throws if the parameter has no value", async () => {
  const ssm = makeFakeSsm(undefined);

  await assert.rejects(
    getDistributionId(ssm, "/pdf-archive/distribution-id"),
    /empty/,
  );
});

test("throws if the parameter's value is an empty string", async () => {
  const ssm = makeFakeSsm("");

  await assert.rejects(
    getDistributionId(ssm, "/pdf-archive/distribution-id"),
    /empty/,
  );
});

function makeFakeCloudFront(options: { fails?: boolean } = {}) {
  const calls: Array<{
    distributionId: string;
    callerReference: string;
    paths: string[];
  }> = [];
  const cloudfront = {
    send: async (command: {
      constructor: { name: string };
      input: {
        DistributionId?: string;
        InvalidationBatch?: {
          CallerReference?: string;
          Paths?: { Items?: string[] };
        };
      };
    }) => {
      assert.equal(command.constructor.name, "CreateInvalidationCommand");
      if (options.fails) {
        throw new Error("simulated CloudFront failure");
      }
      calls.push({
        distributionId: command.input.DistributionId as string,
        callerReference: command.input.InvalidationBatch
          ?.CallerReference as string,
        paths: command.input.InvalidationBatch?.Paths?.Items ?? [],
      });
      return {};
    },
  } as unknown as CloudFrontClient;
  return { cloudfront, calls };
}

test("invalidateCloudFrontPaths sends one CreateInvalidation call with the given distribution, reference and paths", async () => {
  const fake = makeFakeCloudFront();

  await invalidateCloudFrontPaths(fake.cloudfront, "DIST123", "ref-1", [
    "/objects/a.pdf",
    "/objects/a-thumb.jpg",
  ]);

  assert.deepEqual(fake.calls, [
    {
      distributionId: "DIST123",
      callerReference: "ref-1",
      paths: ["/objects/a.pdf", "/objects/a-thumb.jpg"],
    },
  ]);
});

test("invalidateCloudFrontPaths propagates a failure", async () => {
  const fake = makeFakeCloudFront({ fails: true });

  await assert.rejects(
    invalidateCloudFrontPaths(fake.cloudfront, "DIST123", "ref-1", [
      "/objects/a.pdf",
    ]),
  );
});
