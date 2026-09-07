import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { PdfArchiveStack } from "../lib/pdf-archive-stack";

function synthTemplate(): Template {
  const app = new App();
  const stack = new PdfArchiveStack(app, "TestStack", {
    env: { account: "123456789012", region: "ap-northeast-1" },
  });
  return Template.fromStack(stack);
}

test("DataBucket is encrypted, fully blocked from public access, and retained on delete", () => {
  const template = synthTemplate();

  template.hasResource("AWS::S3::Bucket", {
    DeletionPolicy: "Retain",
    UpdateReplacePolicy: "Retain",
    Properties: Match.objectLike({
      BucketEncryption: Match.anyValue(),
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    }),
  });
});

test("WebBucket is not retained (safe to auto-delete)", () => {
  const template = synthTemplate();

  const retainedBuckets = template.findResources("AWS::S3::Bucket", {
    DeletionPolicy: "Retain",
  });
  const destroyableBuckets = template.findResources("AWS::S3::Bucket", {
    DeletionPolicy: "Delete",
  });

  assert.equal(Object.keys(retainedBuckets).length, 1);
  assert.equal(Object.keys(destroyableBuckets).length, 1);
});

test("manifest.json seed only runs on create, guarded by IfNoneMatch", () => {
  const template = synthTemplate();

  const customResources = template.findResources("Custom::AWS");
  const resources = Object.values(customResources);
  assert.equal(
    resources.length,
    1,
    "expected exactly one AwsCustomResource (the manifest seed)",
  );
  const [seedResource] = resources;

  assert.equal(
    seedResource.Properties.Update,
    undefined,
    "onUpdate must stay unimplemented so redeploys never overwrite live manifest data",
  );

  const joinParts = seedResource.Properties.Create["Fn::Join"][1] as unknown[];
  const literalPayload = joinParts
    .filter((part): part is string => typeof part === "string")
    .join("");

  assert.match(literalPayload, /"action":"putObject"/);
  assert.match(literalPayload, /"Key":"manifest\.json"/);
  assert.match(literalPayload, /"IfNoneMatch":"\*"/);
});
