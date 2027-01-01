import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { sessionSubject } from "../../lambda/auth/session";
import { OBJECTS_PREFIX } from "../lib/config";
import {
  assertViewerBuilt,
  ParchivaStack,
  WEB_DIR,
  webInvalidationPaths,
} from "../lib/parchiva-stack";

// Synthesizing bundles every Lambda (esbuild), taking ~10s each time, and these
// tests only ever read the resulting template, so it's built once and shared.
let cachedTemplate: Template | undefined;
function synthTemplate(): Template {
  cachedTemplate ??= buildTemplate();
  return cachedTemplate;
}

function buildTemplate(): Template {
  const app = new App();
  const stack = new ParchivaStack(app, "TestStack", {
    env: { account: "123456789012", region: "ap-northeast-1" },
    basicAuthUsername: "test-user",
    basicAuthPassword: "test-password",
    adminEmail: " Admin@Example.com ",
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

test("DataBucket keeps deleted and overwritten objects recoverable for 30 days, then expires them", () => {
  synthTemplate().hasResourceProperties("AWS::S3::Bucket", {
    BucketName: Match.stringLikeRegexp("-data-"),
    VersioningConfiguration: { Status: "Enabled" },
    LifecycleConfiguration: {
      Rules: [
        {
          Id: "expire-old-versions",
          Status: "Enabled",
          NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          ExpiredObjectDeleteMarker: true,
        },
      ],
    },
  });
});

test("CloudFront can't read old DataBucket versions, so a deleted PDF stops being served", () => {
  const policies = JSON.stringify(
    synthTemplate().findResources("AWS::S3::BucketPolicy"),
  );
  assert.match(policies, /"s3:GetObject"/);
  assert.doesNotMatch(policies, /s3:GetObjectVersion|"s3:Get\*"/);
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

  const [, seedResource] =
    Object.entries(template.findResources("Custom::AWS")).find(([id]) =>
      id.startsWith("SeedManifest"),
    ) ?? [];
  assert.ok(seedResource, "expected a SeedManifest custom resource");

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

test("CloudFront serves only its default *.cloudfront.net domain (no custom domain or certificate)", () => {
  const template = synthTemplate();

  const distributions = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  assert.equal(distributions.length, 1);
  const config = distributions[0].Properties.DistributionConfig;
  assert.equal(config.Aliases, undefined);
  assert.equal(config.ViewerCertificate, undefined);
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
  // Scoped to S3 origins specifically: the distribution also has a third,
  // non-S3 origin (issue-upload-url's Function URL, covered by its own test
  // below) which likewise uses OAC but has no S3OriginConfig at all.
  const s3Origins = origins.filter((origin) => origin.S3OriginConfig);

  assert.equal(s3Origins.length, 2);
  for (const origin of s3Origins) {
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

  const deployments = template.findResources("Custom::CDKBucketDeployment", {
    Properties: Match.objectLike({
      DestinationBucketName: Match.objectLike({
        Ref: Match.stringLikeRegexp("WebBucket"),
      }),
      DistributionId: Match.objectLike({
        Ref: Match.stringLikeRegexp("Distribution"),
      }),
    }),
  });
  const [deployment] = Object.values(deployments);
  assert.ok(deployment, "expected a BucketDeployment into WebBucket");
  const paths: string[] = deployment.Properties.DistributionPaths;

  // Every file under web/ (subdirectories included) plus "/", and nothing
  // else. Compared decoded, since the stack URL-encodes each segment.
  const expected = [
    "/",
    ...readdirSync(WEB_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        `/${relative(WEB_DIR, join(entry.parentPath, entry.name))}`
          .split(sep)
          .join("/"),
      ),
  ].sort();
  assert.deepEqual(paths.map(decodeURIComponent).sort(), expected);
  assert.ok(paths.includes("/index.html"));
  for (const path of paths) {
    assert.ok(!path.includes("*"), `wildcard path: ${path}`);
    assert.ok(!path.startsWith(`/${OBJECTS_PREFIX}`), `objects path: ${path}`);
  }
});

test("webInvalidationPaths lists nested files with / separators, URL-encodes names and skips directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  try {
    writeFileSync(join(dir, "index.html"), "");
    mkdirSync(join(dir, "img"));
    writeFileSync(join(dir, "img", "logo.png"), "");
    writeFileSync(join(dir, "img", "my icon.png"), "");
    writeFileSync(join(dir, "ロゴ.png"), "");

    assert.deepEqual(webInvalidationPaths(dir), [
      "/",
      "/%E3%83%AD%E3%82%B4.png",
      "/img/logo.png",
      "/img/my%20icon.png",
      "/index.html",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the login-check CloudFront Function has every placeholder filled in, without the admin's address", () => {
  const [fn] = Object.values(
    synthTemplate().findResources("AWS::CloudFront::Function"),
  );
  // An Fn::Join, since the signing key is only known at deploy time.
  const [, parts] = fn.Properties.FunctionCode["Fn::Join"];
  const code = parts
    .map((part: unknown) =>
      typeof part === "string" ? part : JSON.stringify(part),
    )
    .join("");

  const basicAuthValue = Buffer.from("test-user:test-password").toString(
    "base64",
  );
  assert.ok(code.includes(`expectedCredentials = "${basicAuthValue}"`));
  assert.match(
    code,
    /SIGNING_KEY = "\{"Fn::GetAtt":\["UserPoolClient[^"]*","ClientSecret"\]\}"/,
  );
  assert.ok(code.includes(sessionSubject("admin@example.com")));
  assert.doesNotMatch(code, /"__[A-Z_]+__"/, "unfilled placeholder");
  assert.doesNotMatch(code, /admin@example\.com/i);
});

test("only the administrator can log in: no self sign-up, no password, one user", () => {
  const template = synthTemplate();

  template.hasResourceProperties("AWS::Cognito::UserPool", {
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    UserPoolTier: "ESSENTIALS",
    // lambda/auth passes the address as the username, so it must be one.
    UsernameAttributes: Match.absent(),
    AliasAttributes: Match.absent(),
    Policies: {
      SignInPolicy: {
        AllowedFirstAuthFactors: Match.arrayWith(["EMAIL_OTP"]),
      },
    },
    EmailConfiguration: Match.objectLike({ EmailSendingAccount: "DEVELOPER" }),
  });
  template.resourceCountIs("AWS::Cognito::UserPoolUser", 1);
  template.hasResourceProperties("AWS::Cognito::UserPoolUser", {
    Username: "admin@example.com",
    MessageAction: "SUPPRESS",
  });
  template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
    GenerateSecret: true,
    ExplicitAuthFlows: ["ALLOW_USER_AUTH"],
  });
});

test("rejects an admin address that isn't an email address, without repeating it", () => {
  assert.throws(
    () =>
      new ParchivaStack(new App(), "BadEmail", {
        basicAuthUsername: "u",
        basicAuthPassword: "p",
        adminEmail: "not-an-address",
      }),
    (error: Error) =>
      /must be an email address/.test(error.message) &&
      !error.message.includes("not-an-address"),
  );
});

function hasViewerAuthAssociation(behavior: {
  FunctionAssociations?: Array<{
    EventType: string;
    FunctionARN: { "Fn::GetAtt": string[] };
  }>;
}): boolean {
  return (behavior.FunctionAssociations ?? []).some(
    (association) =>
      association.EventType === "viewer-request" &&
      /^ViewerAuthFunction/.test(association.FunctionARN["Fn::GetAtt"][0]),
  );
}

test("the login check is associated with the default (web) behavior and every additional behavior, objects/* included", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;

  assert.ok(hasViewerAuthAssociation(config.DefaultCacheBehavior));
  for (const pathPattern of [
    "objects/*",
    "manifest.json",
    "/api/upload-url",
    "/api/delete-pdf",
    "/api/update-metadata",
    "/auth/*",
  ]) {
    assert.ok(
      config.CacheBehaviors.some(
        (b: { PathPattern: string }) => b.PathPattern === pathPattern,
      ),
      `expected a ${pathPattern} cache behavior`,
    );
  }
  for (const behavior of config.CacheBehaviors) {
    assert.ok(
      hasViewerAuthAssociation(behavior),
      `${behavior.PathPattern} must require the login`,
    );
  }
});

test("objects/* has no CORS response headers or preflight handling - the viewer is same-origin", () => {
  const template = synthTemplate();

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;
  const objectsBehavior = config.CacheBehaviors.find(
    (b: { PathPattern: string }) => b.PathPattern === "objects/*",
  );

  // Default GET/HEAD only: no OPTIONS for a cross-origin preflight.
  assert.deepEqual(
    [...(objectsBehavior.AllowedMethods ?? ["GET", "HEAD"])].sort(),
    ["GET", "HEAD"],
  );
  // Only the login check (checked above) - no preflight-answering function.
  assert.equal(objectsBehavior.FunctionAssociations.length, 1);
  assert.equal(objectsBehavior.ResponseHeadersPolicyId, undefined);
  template.resourceCountIs("AWS::CloudFront::ResponseHeadersPolicy", 0);

  // Only the login check remains.
  const functions = Object.keys(
    template.findResources("AWS::CloudFront::Function"),
  );
  assert.equal(functions.length, 1);
  assert.match(functions[0], /^ViewerAuthFunction/);
});

test("the built PDF viewer (web/viewer/) is part of the web deployment", () => {
  const template = synthTemplate();

  const [deployment] = Object.values(
    template.findResources("Custom::CDKBucketDeployment"),
  );
  const paths: string[] = deployment.Properties.DistributionPaths;
  assert.ok(paths.includes("/viewer/index.html"));
});

test("the list page's viewer link points at a file that's actually deployed (no directory index on the S3 origin)", () => {
  const commonJs = readFileSync(join(WEB_DIR, "common.js"), "utf-8");
  const [, viewerPath] =
    commonJs.match(/const PDF_VIEWER_PATH = "([^"]+)";/) ?? [];
  assert.ok(viewerPath, "expected PDF_VIEWER_PATH in web/common.js");
  // CloudFront's defaultRootObject only covers "/", so a path ending in "/"
  // would 403 rather than serve index.html.
  assert.ok(!viewerPath.endsWith("/"), `directory path: ${viewerPath}`);
  assert.ok(existsSync(join(WEB_DIR, viewerPath)), `missing: ${viewerPath}`);
});

test("the built viewer has no .mjs files (a module Worker needs a JavaScript Content-Type, which BucketDeployment may not guess for .mjs)", () => {
  const mjs = readdirSync(join(WEB_DIR, "viewer"), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".mjs"));
  assert.deepEqual(mjs, []);
});

test("assertViewerBuilt throws until web/viewer/index.html exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  try {
    assert.throws(() => assertViewerBuilt(dir), /npm run build:viewer/);
    mkdirSync(join(dir, "viewer"));
    writeFileSync(join(dir, "viewer", "index.html"), "");
    assert.doesNotThrow(() => assertViewerBuilt(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type CacheBehavior = {
  PathPattern: string;
  AllowedMethods: string[];
  TargetOriginId: string;
  FunctionAssociations?: Array<{
    EventType: string;
    FunctionARN: { "Fn::GetAtt": string[] };
  }>;
};

// The JSON POST APIs, each backed by its own Lambda Function URL behind OAC.
const API_ENDPOINTS = [
  { path: "/api/upload-url", functionLogicalId: "IssueUploadUrlFunction" },
  { path: "/api/delete-pdf", functionLogicalId: "DeletePdfFunction" },
  {
    path: "/api/update-metadata",
    functionLogicalId: "UpdateMetadataFunction",
  },
  { path: "/auth/*", functionLogicalId: "AuthFunction" },
];

for (const { path, functionLogicalId } of API_ENDPOINTS) {
  test(`${path} proxies to ${functionLogicalId}'s Function URL via OAC, with the login check and POST allowed`, () => {
    const template = synthTemplate();

    const [distribution] = Object.values(
      template.findResources("AWS::CloudFront::Distribution"),
    );
    const config = distribution.Properties.DistributionConfig;
    const behavior: CacheBehavior | undefined = config.CacheBehaviors.find(
      (b: CacheBehavior) => b.PathPattern === path,
    );

    assert.ok(behavior, `expected a ${path} cache behavior`);
    assert.ok(
      hasViewerAuthAssociation(behavior),
      `${path} must require the same site-wide login`,
    );
    assert.ok(
      behavior.AllowedMethods.includes("POST"),
      `${path} must allow POST - every other behavior defaults to GET/HEAD only`,
    );

    // The origin it points to must be a Lambda Function URL origin protected by
    // an Origin Access Control (not a plain public custom origin).
    const origin = config.Origins.find(
      (o: { Id: string }) => o.Id === behavior.TargetOriginId,
    );
    assert.ok(origin.CustomOriginConfig, "expected a custom (non-S3) origin");
    assert.ok(
      origin.OriginAccessControlId,
      "expected the Lambda Function URL origin to use an Origin Access Control",
    );
    assert.match(
      JSON.stringify(origin.DomainName),
      new RegExp(`${functionLogicalId}FunctionUrl`),
      "the origin must be this function's own Function URL",
    );
  });

  test(`CloudFront is granted lambda:InvokeFunctionUrl and (required since Oct 2025) plain lambda:InvokeFunction on ${functionLogicalId}, scoped to this distribution`, () => {
    const template = synthTemplate();

    const [distributionId] = Object.keys(
      template.findResources("AWS::CloudFront::Distribution"),
    );

    for (const action of [
      "lambda:InvokeFunctionUrl",
      "lambda:InvokeFunction",
    ]) {
      const permissions = Object.values(
        template.findResources("AWS::Lambda::Permission", {
          Properties: Match.objectLike({
            Action: action,
            Principal: "cloudfront.amazonaws.com",
          }),
        }),
      ).filter((permission) =>
        JSON.stringify(permission.Properties.FunctionName).includes(
          functionLogicalId,
        ),
      );

      assert.equal(
        permissions.length,
        1,
        `expected exactly one ${action} permission for CloudFront on ${functionLogicalId} - without both, Lambda rejects otherwise-correctly-OAC-signed requests with a generic 403 Forbidden before the handler ever runs`,
      );
      const [permission] = permissions;
      assert.match(
        JSON.stringify(permission.Properties.SourceArn),
        new RegExp(distributionId),
        "the permission must be scoped to this specific distribution, not any distribution",
      );
      if (action === "lambda:InvokeFunction") {
        assert.equal(
          permission.Properties.InvokedViaFunctionUrl,
          true,
          "must be scoped to function-URL invocations only, not Lambda's regular Invoke API",
        );
      }
    }
  });
}

test("every Function URL keeps AWS_IAM auth (required for OAC's SigV4 signing)", () => {
  const template = synthTemplate();

  const urls = Object.values(template.findResources("AWS::Lambda::Url"));
  assert.equal(
    urls.length,
    API_ENDPOINTS.length,
    "only the API functions have a Function URL",
  );
  for (const url of urls) {
    assert.equal(url.Properties.AuthType, "AWS_IAM");
  }
});

test("OACs exist only for the 2 S3 buckets and the API Lambda Function URLs", () => {
  const template = synthTemplate();

  assert.equal(
    Object.keys(template.findResources("AWS::CloudFront::OriginAccessControl"))
      .length,
    2 + API_ENDPOINTS.length,
  );
});

function policyStatements(
  policy: Record<string, unknown>,
): Array<{ Action: string | string[]; Resource: unknown }> {
  const { PolicyDocument } = policy.Properties as {
    PolicyDocument: {
      Statement: Array<{ Action: string | string[]; Resource: unknown }>;
    };
  };
  return PolicyDocument.Statement;
}

function grantsAction(
  statement: { Action: string | string[] },
  pattern: RegExp,
): boolean {
  return [statement.Action].flat().some((action) => pattern.test(action));
}

test("delete-pdf may delete only under objects/ (never manifest.json), and no other function can delete from DataBucket", () => {
  const template = synthTemplate();

  const policies = Object.entries(template.findResources("AWS::IAM::Policy"));
  const [, deletePolicy] =
    policies.find(([id]) => id.startsWith("DeletePdfFunction")) ?? [];
  assert.ok(deletePolicy, "expected delete-pdf's IAM policy");

  const deleteStatements = policyStatements(deletePolicy).filter((statement) =>
    grantsAction(statement, /^s3:DeleteObject/),
  );
  assert.equal(deleteStatements.length, 1);
  const deleteResource = JSON.stringify(deleteStatements[0].Resource);
  assert.match(deleteResource, /\/objects\/\*/);
  assert.doesNotMatch(deleteResource, /manifest\.json/);

  // Every other policy that grants DeleteObject must not touch DataBucket
  // (e.g. the WebBucket auto-delete custom resource legitimately can).
  for (const [id, policy] of policies) {
    if (id.startsWith("DeletePdfFunction")) continue;
    for (const statement of policyStatements(policy)) {
      if (grantsAction(statement, /^s3:DeleteObject/)) {
        assert.doesNotMatch(
          JSON.stringify(statement.Resource),
          /DataBucket/,
          `${id} must not be able to delete from DataBucket`,
        );
      }
    }
  }
});

test("update-metadata can only read and write manifest.json (no PDFs, CloudFront or SSM), plus invoke generate-thumbnail", () => {
  const template = synthTemplate();

  const policies = Object.entries(template.findResources("AWS::IAM::Policy"));
  const [, policy] =
    policies.find(([id]) => id.startsWith("UpdateMetadataFunction")) ?? [];
  assert.ok(policy, "expected update-metadata's IAM policy");

  const statements = policyStatements(policy);
  assert.ok(statements.length > 0);
  for (const statement of statements) {
    const actions = [statement.Action].flat();
    assert.ok(
      actions.every((action) =>
        /^(s3:(Get|List|Put|Abort)|lambda:InvokeFunction$)/.test(action),
      ),
      `only S3 read/write or the generate-thumbnail invoke are expected, got ${actions}`,
    );
    assert.doesNotMatch(
      JSON.stringify(statement.Resource),
      /objects/,
      "must have no access under objects/",
    );
  }
  // Writes are scoped to manifest.json alone.
  const writes = statements.filter((statement) =>
    grantsAction(statement, /^s3:PutObject/),
  );
  assert.equal(writes.length, 1);
  assert.match(JSON.stringify(writes[0].Resource), /manifest\.json/);
});

test("delete-pdf never references the distribution (that would make the stack circular), reading its id from an SSM parameter instead", () => {
  const template = synthTemplate();

  const functions = Object.entries(
    template.findResources("AWS::Lambda::Function"),
  );
  const [, deleteFunction] =
    functions.find(([id]) => id.startsWith("DeletePdfFunction")) ?? [];
  assert.ok(deleteFunction, "expected the delete-pdf function");
  const policies = Object.entries(template.findResources("AWS::IAM::Policy"));
  const [, deletePolicy] =
    policies.find(([id]) => id.startsWith("DeletePdfFunction")) ?? [];
  assert.ok(deletePolicy);

  assert.doesNotMatch(
    JSON.stringify([deleteFunction, deletePolicy]),
    /"Ref":"Distribution/,
    "no Ref to the distribution from the function or its policy",
  );

  const parameterName =
    deleteFunction.Properties.Environment.Variables
      .DISTRIBUTION_ID_PARAMETER_NAME;
  assert.equal(parameterName, "/parchiva/distribution-id");
  template.hasResourceProperties(
    "AWS::SSM::Parameter",
    Match.objectLike({
      Name: parameterName,
      Value: Match.objectLike({ Ref: Match.stringLikeRegexp("^Distribution") }),
    }),
  );

  // It may invalidate CloudFront and read exactly that one parameter.
  const statements = policyStatements(deletePolicy);
  const invalidation = statements.filter((statement) =>
    grantsAction(statement, /^cloudfront:CreateInvalidation$/),
  );
  assert.equal(invalidation.length, 1);
  const ssm = statements.filter((statement) =>
    grantsAction(statement, /^ssm:GetParameter$/),
  );
  assert.equal(ssm.length, 1);
  assert.match(
    JSON.stringify(ssm[0].Resource),
    /parameter\/parchiva\/distribution-id/,
  );
});

test("Data Bucket allows browser PUT to a presigned URL only from the distribution's own domain", () => {
  const template = synthTemplate();

  // The bucket itself carries no CORS: it's applied by the DataBucketCors
  // custom resource once the distribution (and so its domain) exists.
  const buckets = template.findResources("AWS::S3::Bucket");
  const [dataBucketId, dataBucket] =
    Object.entries(buckets).find(([id]) => id.startsWith("DataBucket")) ?? [];
  assert.ok(dataBucket, "expected a DataBucket resource");
  assert.equal(dataBucket.Properties.CorsConfiguration, undefined);

  const [distributionId] = Object.keys(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const [, cors] =
    Object.entries(template.findResources("Custom::AWS")).find(([id]) =>
      id.startsWith("DataBucketCors"),
    ) ?? [];
  assert.ok(cors, "expected a DataBucketCors custom resource");

  // Create is a JSON string built with Fn::Join; render the tokens it joins
  // into a readable placeholder so the parsed call can be compared directly.
  const render = (call: { "Fn::Join": [string, unknown[]] }) =>
    JSON.parse(
      call["Fn::Join"][1]
        .map((part) =>
          typeof part === "string"
            ? part
            : JSON.stringify(part) === JSON.stringify({ Ref: dataBucketId })
              ? "<DataBucket>"
              : JSON.stringify(part) ===
                  JSON.stringify({
                    "Fn::GetAtt": [distributionId, "DomainName"],
                  })
                ? "<DistributionDomainName>"
                : assert.fail(`unexpected token ${JSON.stringify(part)}`),
        )
        .join(""),
    );
  const create = render(cors.Properties.Create);
  assert.equal(create.action, "putBucketCors");
  assert.deepEqual(create.parameters, {
    Bucket: "<DataBucket>",
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedMethods: ["PUT"],
          AllowedOrigins: ["https://<DistributionDomainName>"],
          AllowedHeaders: ["content-type"],
        },
      ],
    },
  });
  // Must also run on update, or a changed rule would never reach the bucket
  // after the first deploy.
  assert.deepEqual(render(cors.Properties.Update), create);

  // Its role may only set CORS, and only on DataBucket.
  const [, corsPolicy] =
    Object.entries(template.findResources("AWS::IAM::Policy")).find(([id]) =>
      id.startsWith("DataBucketCorsCustomResourcePolicy"),
    ) ?? [];
  assert.ok(corsPolicy, "expected a DataBucketCors IAM policy");
  assert.deepEqual(
    policyStatements(corsPolicy).map(({ Action, Resource }) => ({
      Action,
      Resource,
    })),
    [
      {
        Action: "s3:PutBucketCors",
        Resource: { "Fn::GetAtt": [dataBucketId, "Arn"] },
      },
    ],
  );
});

test("generate-thumbnail is sized for Ghostscript on large PDFs: bigger memory/timeout/storage, pinned arm64 architecture and the Ghostscript layer", () => {
  const template = synthTemplate();

  const functions = Object.entries(
    template.findResources("AWS::Lambda::Function"),
  );
  const [, fn] =
    functions.find(([id]) => id.startsWith("GenerateThumbnailFunction")) ?? [];
  assert.ok(fn, "expected the generate-thumbnail function");

  assert.equal(fn.Properties.MemorySize, 1536);
  assert.equal(fn.Properties.Timeout, 180);
  assert.equal(fn.Properties.EphemeralStorage.Size, 2048);
  assert.deepEqual(fn.Properties.Architectures, ["arm64"]);
  assert.equal(fn.Properties.Layers.length, 1);
  assert.match(
    JSON.stringify(fn.Properties.Layers[0]),
    /layer:ghostscript-arm64:/,
  );
});

test("generate-thumbnail can read/write objects/* and manifest.json (plus its own DLQ), and invalidate/read only its one CloudFront/SSM resource - never delete", () => {
  const template = synthTemplate();

  const functions = Object.entries(
    template.findResources("AWS::Lambda::Function"),
  );
  const [, thumbnailFunction] =
    functions.find(([id]) => id.startsWith("GenerateThumbnailFunction")) ?? [];
  assert.ok(thumbnailFunction, "expected the generate-thumbnail function");
  const policies = Object.entries(template.findResources("AWS::IAM::Policy"));
  const [, policy] =
    policies.find(([id]) => id.startsWith("GenerateThumbnailFunction")) ?? [];
  assert.ok(policy, "expected generate-thumbnail's IAM policy");

  // Same reasoning as delete-pdf below: this function can't reference the
  // distribution directly (see docs/thumbnail-regenerate-design.md decision
  // 5), so the ID comes from the same SSM parameter, read at runtime.
  assert.doesNotMatch(
    JSON.stringify([thumbnailFunction, policy]),
    /"Ref":"Distribution/,
    "no Ref to the distribution from the function or its policy",
  );
  const parameterName =
    thumbnailFunction.Properties.Environment.Variables
      .DISTRIBUTION_ID_PARAMETER_NAME;
  assert.equal(parameterName, "/parchiva/distribution-id");

  const statements = policyStatements(policy);
  for (const statement of statements) {
    const actions = [statement.Action].flat();
    assert.ok(
      actions.every((action) =>
        /^(s3:(Get|List|Put|Abort)|sqs:|cloudfront:CreateInvalidation$|ssm:GetParameter$)/.test(
          action,
        ),
      ),
      `only S3 read/write, SQS (DLQ), or the one CloudFront/SSM action are expected, got ${actions}`,
    );
  }
  assert.ok(
    !statements.some((statement) =>
      grantsAction(statement, /^s3:DeleteObject/),
    ),
    "must not be able to delete anything",
  );

  // grantRead()/grantPut() are called once for objects/* and once for
  // manifest.json; CDK does not merge these into a single statement per
  // action, so read (and write) access is spread across multiple
  // statements - assert on the combined resources rather than assuming
  // exactly one statement per action.
  const reads = statements.filter((statement) =>
    grantsAction(statement, /^s3:GetObject/),
  );
  assert.ok(reads.length > 0, "expected at least one read statement");
  const readResources = JSON.stringify(reads.map((s) => s.Resource));
  assert.match(readResources, /manifest\.json/);
  assert.match(readResources, /\/objects\/\*/);

  const writes = statements.filter((statement) =>
    grantsAction(statement, /^s3:PutObject/),
  );
  assert.ok(writes.length > 0, "expected at least one write statement");
  const writeResources = JSON.stringify(writes.map((s) => s.Resource));
  assert.match(writeResources, /manifest\.json/);
  assert.match(writeResources, /\/objects\/\*/);

  // Only for invalidating a regenerated thumbnail (decision 5) - scoped the
  // same way as delete-pdf's own invalidation permission.
  const invalidation = statements.filter((statement) =>
    grantsAction(statement, /^cloudfront:CreateInvalidation$/),
  );
  assert.equal(invalidation.length, 1);
  const ssm = statements.filter((statement) =>
    grantsAction(statement, /^ssm:GetParameter$/),
  );
  assert.equal(ssm.length, 1);
  assert.match(
    JSON.stringify(ssm[0].Resource),
    /parameter\/parchiva\/distribution-id/,
  );
});

test("generate-thumbnail has no Function URL and isn't reachable through CloudFront - only update-manifest (or a manual invoke) can call it", () => {
  const template = synthTemplate();

  const functionUrls = template.findResources("AWS::Lambda::Url");
  for (const url of Object.values(functionUrls)) {
    assert.doesNotMatch(
      JSON.stringify(url.Properties.TargetFunctionArn),
      /GenerateThumbnailFunction/,
      "generate-thumbnail must not have a Function URL",
    );
  }

  const [distribution] = Object.values(
    template.findResources("AWS::CloudFront::Distribution"),
  );
  const config = distribution.Properties.DistributionConfig;
  const allOrigins = JSON.stringify(config.Origins);
  assert.doesNotMatch(allOrigins, /GenerateThumbnailFunction/);
});

test("update-manifest and update-metadata are the only functions granted lambda:InvokeFunction on generate-thumbnail, and both pass its function name via an env var", () => {
  const template = synthTemplate();

  const functions = template.findResources("AWS::Lambda::Function");
  const policies = Object.entries(template.findResources("AWS::IAM::Policy"));

  for (const prefix of ["UpdateManifestFunction", "UpdateMetadataFunction"]) {
    const [, fn] =
      Object.entries(functions).find(([id]) => id.startsWith(prefix)) ?? [];
    assert.ok(fn, `expected ${prefix}`);
    assert.match(
      JSON.stringify(
        fn.Properties.Environment.Variables.GENERATE_THUMBNAIL_FUNCTION_NAME,
      ),
      /GenerateThumbnailFunction/,
      `${prefix} should pass generate-thumbnail's name via an env var`,
    );

    const [, policy] = policies.find(([id]) => id.startsWith(prefix)) ?? [];
    assert.ok(policy, `expected ${prefix}'s IAM policy`);
    const invokeStatements = policyStatements(policy).filter((statement) =>
      grantsAction(statement, /^lambda:InvokeFunction$/),
    );
    assert.equal(invokeStatements.length, 1);
    assert.match(
      JSON.stringify(invokeStatements[0].Resource),
      /GenerateThumbnailFunction/,
    );
  }

  // Nothing else (S3/manifest access) should be able to invoke a Lambda.
  for (const [id, otherPolicy] of policies) {
    if (
      id.startsWith("UpdateManifestFunction") ||
      id.startsWith("UpdateMetadataFunction")
    ) {
      continue;
    }
    for (const statement of policyStatements(otherPolicy)) {
      assert.ok(
        !grantsAction(statement, /^lambda:Invoke/),
        `${id} must not be granted lambda:Invoke*`,
      );
    }
  }
});

test("S3 still notifies only update-manifest on objects/*.pdf uploads - generate-thumbnail is reached via update-manifest's invoke, not a second S3 notification", () => {
  const template = synthTemplate();

  const notifications = template.findResources("Custom::S3BucketNotifications");
  const [notification] = Object.values(notifications);
  const config = JSON.stringify(
    notification.Properties.NotificationConfiguration,
  );
  assert.match(config, /UpdateManifestFunction/);
  assert.doesNotMatch(config, /GenerateThumbnailFunction/);
});
