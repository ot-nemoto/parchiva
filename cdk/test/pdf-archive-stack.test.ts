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

test("update-manifest DLQ enforces TLS-only access", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "AWS::SQS::QueuePolicy",
    Match.objectLike({
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      }),
    }),
  );
});

test("update-manifest Lambda's failed async invocations are routed to the DLQ", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "AWS::Lambda::EventInvokeConfig",
    Match.objectLike({
      FunctionName: Match.objectLike({
        Ref: Match.stringLikeRegexp("UpdateManifestFunction"),
      }),
      DestinationConfig: {
        OnFailure: {
          Destination: Match.objectLike({
            "Fn::GetAtt": Match.arrayWith([
              Match.stringLikeRegexp("UpdateManifestDlq"),
            ]),
          }),
        },
      },
    }),
  );
});

test("update-manifest is triggered by S3 ObjectCreated:Put under objects/*.pdf", () => {
  const template = synthTemplate();

  const customResources = template.findResources(
    "Custom::S3BucketNotifications",
  );
  const [notification] = Object.values(customResources);
  assert.ok(notification, "expected a bucket notification custom resource");

  const config = JSON.stringify(
    notification.Properties.NotificationConfiguration,
  );
  assert.match(config, /"Events":\["s3:ObjectCreated:Put"\]/);
  assert.match(config, /"Name":"prefix","Value":"objects\/"/);
  assert.match(config, /"Name":"suffix","Value":"\.pdf"/);
});

test("cleanup-pending has no trigger (no Function URL, EventInvokeConfig, or S3 notification target) and no delete permission", () => {
  const template = synthTemplate();

  const functionUrls = template.findResources("AWS::Lambda::Url");
  const eventInvokeConfigs = template.findResources(
    "AWS::Lambda::EventInvokeConfig",
    {
      Properties: Match.objectLike({
        FunctionName: Match.objectLike({
          Ref: Match.stringLikeRegexp("CleanupPendingFunction"),
        }),
      }),
    },
  );
  assert.equal(
    Object.keys(eventInvokeConfigs).length,
    0,
    "cleanup-pending must not have an async-invoke config (it isn't invoked asynchronously by anything)",
  );

  for (const url of Object.values(functionUrls)) {
    assert.doesNotMatch(
      JSON.stringify(url.Properties.TargetFunctionArn),
      /CleanupPendingFunction/,
      "cleanup-pending must not have a Function URL - manual aws lambda invoke only",
    );
  }

  const notifications = template.findResources("Custom::S3BucketNotifications");
  const [notification] = Object.values(notifications);
  assert.doesNotMatch(
    JSON.stringify(notification.Properties.NotificationConfiguration),
    /CleanupPendingFunction/,
    "cleanup-pending must not be wired to any S3 event notification",
  );

  const policies = template.findResources("AWS::IAM::Policy", {
    Properties: Match.objectLike({
      PolicyName: Match.stringLikeRegexp("CleanupPendingFunction"),
    }),
  });
  const [policy] = Object.values(policies);
  const actions = JSON.stringify(policy.Properties.PolicyDocument.Statement);
  assert.doesNotMatch(
    actions,
    /DeleteObject/,
    "cleanup-pending must not be granted s3:DeleteObject*",
  );
});
