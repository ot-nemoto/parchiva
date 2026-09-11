import assert from "node:assert/strict";
import { test } from "node:test";
import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import { PdfArchiveStack } from "../lib/pdf-archive-stack";

function synthTemplate(): Template {
  const app = new App();
  const certStack = new Stack(app, "CertStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const certificate = Certificate.fromCertificateArn(
    certStack,
    "Certificate",
    "arn:aws:acm:us-east-1:123456789012:certificate/test-certificate-id",
  );

  const stack = new PdfArchiveStack(app, "TestStack", {
    env: { account: "123456789012", region: "ap-northeast-1" },
    certificate,
    basicAuthUsername: "test-user",
    basicAuthPassword: "test-password",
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

test("only DataBucket is retained - WebBucket is safe to auto-delete", () => {
  const template = synthTemplate();

  const buckets = template.findResources("AWS::S3::Bucket");
  // Bound to each bucket's own logical id (not just an overall count), so a
  // regression that flips *which* bucket is retained can't hide behind a
  // matching 1-retained/1-destroyable total.
  for (const prefix of ["DataBucket", "WebBucket"]) {
    const [id, bucket] =
      Object.entries(buckets).find(([bucketId]) =>
        bucketId.startsWith(prefix),
      ) ?? [];
    assert.ok(id && bucket, `expected a bucket with logical id "${prefix}*"`);
    assert.equal(
      bucket.DeletionPolicy,
      prefix === "DataBucket" ? "Retain" : "Delete",
      `${prefix} has the wrong DeletionPolicy`,
    );
  }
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

test("CloudFront serves the custom domain over the given (us-east-1) certificate", () => {
  const template = synthTemplate();

  // The real app threads a real cross-stack (us-east-1) Certificate construct
  // through props.certificate (see cdk/bin/pdf-archive.ts); this fixture uses
  // an imported ARN instead, which is enough to confirm the Distribution is
  // wired to whatever certificate it's given.
  template.hasResourceProperties(
    "AWS::CloudFront::Distribution",
    Match.objectLike({
      DistributionConfig: Match.objectLike({
        Aliases: ["pdf.nemoto.click"],
        ViewerCertificate: Match.objectLike({
          AcmCertificateArn:
            "arn:aws:acm:us-east-1:123456789012:certificate/test-certificate-id",
        }),
      }),
    }),
  );
});

test("objects/* and manifest.json get distinct cache policies from the default (web) behavior", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;

  const objectsBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "objects/*",
  );
  const manifestBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "manifest.json",
  );

  assert.ok(objectsBehavior, "expected an objects/* cache behavior");
  assert.ok(manifestBehavior, "expected a manifest.json cache behavior");

  // manifest.json must use the AWS-managed CachingDisabled policy so updates
  // (new uploads, pending -> confirmed) are visible immediately.
  assert.equal(
    manifestBehavior.CachePolicyId,
    "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
  );

  // objects/*, the default behavior, and manifest.json must all use different
  // cache policies (the long-TTL immutable one, the short-TTL web one, and
  // CachingDisabled, respectively) - not accidentally share one.
  const policyIds = new Set([
    config.DefaultCacheBehavior.CachePolicyId.Ref,
    objectsBehavior.CachePolicyId.Ref,
    manifestBehavior.CachePolicyId,
  ]);
  assert.equal(policyIds.size, 3);
});

test("both S3 origins use Origin Access Control, not the legacy OAI", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const origins = distribution.Properties.DistributionConfig.Origins as Array<{
    OriginAccessControlId?: unknown;
    S3OriginConfig?: { OriginAccessIdentity?: string };
  }>;

  assert.equal(origins.length, 2);
  for (const origin of origins) {
    assert.ok(
      origin.OriginAccessControlId,
      "expected an OriginAccessControlId on every S3 origin",
    );
    assert.equal(
      origin.S3OriginConfig?.OriginAccessIdentity,
      "",
      "OAI should be empty - OAC is used instead",
    );
  }

  assert.equal(
    Object.keys(template.findResources("AWS::CloudFront::OriginAccessControl"))
      .length,
    2,
  );
});

test("requests to the bare domain serve index.html instead of 403ing", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "AWS::CloudFront::Distribution",
    Match.objectLike({
      DistributionConfig: Match.objectLike({
        DefaultRootObject: "index.html",
      }),
    }),
  );
});

test("web/ deploys to WebBucket and invalidates only the deployed web paths (not objects/*)", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "Custom::CDKBucketDeployment",
    Match.objectLike({
      DestinationBucketName: Match.objectLike({
        Ref: Match.stringLikeRegexp("WebBucket"),
      }),
      DistributionId: Match.objectLike({
        Ref: Match.stringLikeRegexp("Distribution"),
      }),
      DistributionPaths: ["/", "/index.html", "/app.js", "/style.css"],
    }),
  );
});

test("the Basic Auth CloudFront Function embeds the given credentials, not the placeholder", () => {
  const template = synthTemplate();

  const expectedValue = Buffer.from("test-user:test-password").toString(
    "base64",
  );

  template.hasResourceProperties(
    "AWS::CloudFront::Function",
    Match.objectLike({
      FunctionCode: Match.stringLikeRegexp(
        `expectedCredentials = "${expectedValue}"`,
      ),
    }),
  );
  const [fn] = Object.values(
    template.findResources("AWS::CloudFront::Function"),
  );
  assert.doesNotMatch(
    fn.Properties.FunctionCode,
    /__BASIC_AUTH_VALUE__/,
    "the placeholder must always be substituted",
  );
});

function hasBasicAuthAssociation(behavior: {
  FunctionAssociations?: Array<{
    EventType: string;
    FunctionARN: { "Fn::GetAtt": string[] };
  }>;
}): boolean {
  return (behavior.FunctionAssociations ?? []).some(
    (association) =>
      association.EventType === "viewer-request" &&
      /^BasicAuthFunction/.test(association.FunctionARN["Fn::GetAtt"][0]),
  );
}

test("Basic Auth is associated with the default (web) and manifest.json behaviors, but not objects/*", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;

  assert.ok(hasBasicAuthAssociation(config.DefaultCacheBehavior));

  const manifestBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "manifest.json",
  );
  assert.ok(hasBasicAuthAssociation(manifestBehavior));

  const objectsBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "objects/*",
  );
  assert.ok(
    !hasBasicAuthAssociation(objectsBehavior),
    "objects/* must not have Basic Auth - it's protected only by the unguessable random id",
  );
});

test("objects/* allows OPTIONS and answers preflight itself, so a non-simple cross-origin fetch() isn't rejected before the CORS policy can apply", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;
  const objectsBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "objects/*",
  );

  assert.deepEqual(
    [...objectsBehavior.AllowedMethods].sort(),
    ["GET", "HEAD", "OPTIONS"].sort(),
  );

  const associations = objectsBehavior.FunctionAssociations ?? [];
  assert.equal(associations.length, 1);
  assert.equal(associations[0].EventType, "viewer-request");
  assert.match(
    associations[0].FunctionARN["Fn::GetAtt"][0],
    /^ObjectsCorsPreflightFunction/,
  );

  template.hasResourceProperties(
    "AWS::CloudFront::Function",
    Match.objectLike({
      FunctionCode: Match.stringLikeRegexp('request\\.method === "OPTIONS"'),
    }),
  );
});

test("objects/* returns a permissive CORS response header policy allowing cross-origin fetch()", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;
  const objectsBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "objects/*",
  );
  assert.ok(
    objectsBehavior.ResponseHeadersPolicyId,
    "expected objects/* to have a ResponseHeadersPolicy attached",
  );

  const manifestBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "manifest.json",
  );
  assert.equal(
    manifestBehavior.ResponseHeadersPolicyId,
    undefined,
    "manifest.json must not get the same permissive CORS policy",
  );

  template.hasResourceProperties(
    "AWS::CloudFront::ResponseHeadersPolicy",
    Match.objectLike({
      ResponseHeadersPolicyConfig: Match.objectLike({
        CorsConfig: Match.objectLike({
          AccessControlAllowCredentials: false,
          AccessControlAllowOrigins: { Items: ["*"] },
          AccessControlAllowMethods: { Items: Match.arrayWith(["GET"]) },
          // Accept-Ranges/Content-Range/ETag aren't CORS safelisted, so a
          // cross-origin viewer's JS can't read them without this - which
          // Range-based partial loading (PDF viewers) depends on.
          // Content-Length is already safelisted; listed here for clarity.
          AccessControlExposeHeaders: {
            Items: Match.arrayWith([
              "Accept-Ranges",
              "Content-Range",
              "Content-Length",
              "ETag",
            ]),
          },
          OriginOverride: true,
        }),
      }),
    }),
  );
});
