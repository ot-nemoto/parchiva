import assert from "node:assert/strict";
import { test } from "node:test";
import type { SSMClient } from "@aws-sdk/client-ssm";
import { getDistributionId, invalidateCloudFrontPaths } from "./distribution";
import { makeFakeCloudFront } from "./test-support";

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

test("invalidateCloudFrontPaths sends one CreateInvalidation call with the given distribution, reference and paths", async () => {
  const fake = makeFakeCloudFront();

  await invalidateCloudFrontPaths(fake.cloudfront, "DIST123", "ref-1", [
    "/objects/a.pdf",
    "/objects/a-thumb.jpg",
  ]);

  assert.deepEqual(fake.invalidations, [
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
