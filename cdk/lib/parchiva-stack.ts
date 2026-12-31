import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Size,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import {
  AllowedMethods,
  type BehaviorOptions,
  CachePolicy,
  Function as CloudFrontFunction,
  Distribution,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  type IOrigin,
  OriginRequestPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import {
  FunctionUrlOrigin,
  S3BucketOrigin,
} from "aws-cdk-lib/aws-cloudfront-origins";
import {
  AccountRecovery,
  type CfnUserPool,
  CfnUserPoolClient,
  CfnUserPoolUser,
  FeaturePlan,
  UserPool,
  UserPoolEmail,
} from "aws-cdk-lib/aws-cognito";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  FunctionUrlAuthType,
  LayerVersion,
} from "aws-cdk-lib/aws-lambda";
import { SqsDestination } from "aws-cdk-lib/aws-lambda-destinations";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  EventType,
  HttpMethods,
} from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { LambdaDestination } from "aws-cdk-lib/aws-s3-notifications";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import {
  normalizeEmail,
  SESSION_COOKIE,
  sessionSubject,
} from "../../lambda/auth/session";
import {
  DISTRIBUTION_ID_PARAMETER_NAME,
  MANIFEST_KEY,
  NAMING_PREFIX,
  OBJECTS_PREFIX,
} from "./config";

const INITIAL_MANIFEST = JSON.stringify({ version: 1, items: [] });

export const WEB_DIR = join(__dirname, "../../web");

/**
 * CloudFront paths to invalidate on each web/ deploy: "/" (served as
 * index.html via defaultRootObject) plus every file BucketDeployment uploads.
 * Derived from the directory so a newly added asset can't be forgotten (see
 * issue #103: /tag-input.js was missing from the old hand-written list).
 * Each segment is URL-encoded, as CloudFront requires for spaces and
 * non-ASCII characters in invalidation paths.
 */
export function webInvalidationPaths(webDir: string = WEB_DIR): string[] {
  const files = readdirSync(webDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(webDir, join(entry.parentPath, entry.name)))
    .map((path) => `/${path.split(sep).map(encodeURIComponent).join("/")}`)
    .sort();
  return ["/", ...files];
}

/**
 * Throws unless the PDF viewer has been built into web/viewer/ (`npm run
 * build:viewer`). That directory is gitignored build output, so a fresh
 * checkout doesn't have it - and deploying without it would silently ship a
 * listing whose "別画面で開く" links all 404, with BucketDeployment's prune
 * also deleting any previously deployed viewer.
 */
export function assertViewerBuilt(webDir: string = WEB_DIR): void {
  const viewerIndex = join(webDir, "viewer", "index.html");
  if (!existsSync(viewerIndex)) {
    throw new Error(
      `PDF viewer is not built (${viewerIndex} not found). Run \`npm run build:viewer\` first.`,
    );
  }
}

export interface ParchivaStackProps extends StackProps {
  /** Credentials for the site-wide Basic Auth CloudFront Function. */
  basicAuthUsername: string;
  basicAuthPassword: string;
  /**
   * The only address that can log in. Must be a verified Amazon SES identity
   * in this region: the login codes are sent to it, and from it.
   */
  adminEmail: string;
}

export class ParchivaStack extends Stack {
  constructor(scope: Construct, id: string, props: ParchivaStackProps) {
    super(scope, id, props);

    const dataBucket = new Bucket(this, "DataBucket", {
      bucketName: `${NAMING_PREFIX}-data-${this.account}-${this.region}`,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Holds original PDFs; never let a stack update/destroy delete real data.
      removalPolicy: RemovalPolicy.RETAIN,
      // Lets a PDF deleted by mistake, or a bad manifest.json write, be undone
      // for 30 days (see README "削除したPDFを元に戻す"). Deleted PDFs still
      // stop being served right away: CloudFront may only read the current
      // version. The lifecycle rule keeps old versions from piling up.
      versioned: true,
      lifecycleRules: [
        {
          id: "expire-old-versions",
          noncurrentVersionExpiration: Duration.days(30),
          expiredObjectDeleteMarker: true,
        },
      ],
      // No `cors` here: its allowed origin is the distribution's own domain,
      // which can't be referenced from this bucket (the distribution uses it
      // as an origin, so that would be circular). See DataBucketCors below.
    });

    const webBucket = new Bucket(this, "WebBucket", {
      bucketName: `${NAMING_PREFIX}-web-${this.account}-${this.region}`,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Static site assets are regenerated on every deploy (#9), safe to discard.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Seeds manifest.json once on stack creation only (onUpdate is intentionally
    // omitted so later `cdk deploy` runs never touch/overwrite live manifest data).
    // IfNoneMatch guards against clobbering it if the object already exists.
    new AwsCustomResource(this, "SeedManifest", {
      onCreate: {
        service: "S3",
        action: "putObject",
        parameters: {
          Bucket: dataBucket.bucketName,
          Key: MANIFEST_KEY,
          Body: INITIAL_MANIFEST,
          ContentType: "application/json",
          IfNoneMatch: "*",
        },
        physicalResourceId: PhysicalResourceId.of("manifest-json-seed"),
        ignoreErrorCodesMatching: "PreconditionFailed",
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: [dataBucket.arnForObjects(MANIFEST_KEY)],
      }),
    });

    const issueUploadUrlFn = new NodejsFunction(
      this,
      "IssueUploadUrlFunction",
      {
        functionName: `${NAMING_PREFIX}-issue-upload-url`,
        entry: join(__dirname, "../../lambda/issue-upload-url/index.ts"),
        handler: "handler",
        timeout: Duration.seconds(10),
        memorySize: 256,
        environment: {
          DATA_BUCKET_NAME: dataBucket.bucketName,
        },
      },
    );
    // grantRead+grantPut (not grantReadWrite) so this function can't delete manifest.json.
    dataBucket.grantRead(issueUploadUrlFn, MANIFEST_KEY);
    dataBucket.grantPut(issueUploadUrlFn, MANIFEST_KEY);
    dataBucket.grantPut(issueUploadUrlFn, `${OBJECTS_PREFIX}*`);

    // AWS_IAM auth: only SigV4-signed requests can call this directly - either
    // the CLI (`aws lambda invoke`, a separate Invoke API call that doesn't go
    // through this Function URL at all) or CloudFront itself via the Origin
    // Access Control below (which signs on the distribution's behalf, so the
    // browser upload UI never needs AWS credentials of its own). authType
    // stays AWS_IAM rather than NONE - OAC requires it (see
    // docs/upload-ui-design.md decision 2) - so this Function URL still can't
    // be invoked directly by an arbitrary caller.
    const issueUploadUrlFunctionUrl = issueUploadUrlFn.addFunctionUrl({
      authType: FunctionUrlAuthType.AWS_IAM,
    });

    // Deletes a confirmed PDF (S3 object, CloudFront cache, manifest entry -
    // see docs/delete-pdf-design.md). Kept separate from issue-upload-url so
    // the delete permission lives on this one function only.
    const deletePdfFn = new NodejsFunction(this, "DeletePdfFunction", {
      functionName: `${NAMING_PREFIX}-delete-pdf`,
      entry: join(__dirname, "../../lambda/delete-pdf/index.ts"),
      handler: "handler",
      timeout: Duration.seconds(15),
      memorySize: 256,
      environment: {
        DATA_BUCKET_NAME: dataBucket.bucketName,
        DISTRIBUTION_ID_PARAMETER_NAME,
      },
    });
    // Delete only under objects/ - never manifest.json (grantRead+grantPut, as
    // for the other functions, since it only rewrites the manifest).
    dataBucket.grantRead(deletePdfFn, MANIFEST_KEY);
    dataBucket.grantPut(deletePdfFn, MANIFEST_KEY);
    dataBucket.grantDelete(deletePdfFn, `${OBJECTS_PREFIX}*`);
    this.grantDistributionAccess(deletePdfFn);
    const deletePdfFunctionUrl = deletePdfFn.addFunctionUrl({
      authType: FunctionUrlAuthType.AWS_IAM,
    });

    // Rasterizes a confirmed PDF's first page to a JPEG thumbnail (see
    // docs/pdf-thumbnail-design.md). Invoked asynchronously by
    // update-manifest right after each confirm (decision 2 below), by
    // update-metadata when a viewer asks to regenerate one (docs/thumbnail-
    // regenerate-design.md decision 3), or manually for backfill (decision
    // 8). Sized well above the other Lambdas - and given a pinned
    // architecture + Ghostscript Layer - specifically for running Ghostscript
    // on PDFs up to ~500MB (decision 6).
    //
    // The version number was last verified against the live ARN with
    // `aws lambda get-layer-version --layer-name arn:aws:lambda:<region>:764866452798:layer:ghostscript-arm64 --version-number <N> --region <region>`
    // (see decision 1) - re-verify and bump before assuming this is current.
    const GHOSTSCRIPT_ARM64_LAYER_VERSION = 2;
    const ghostscriptLayer = LayerVersion.fromLayerVersionArn(
      this,
      "GhostscriptLayer",
      `arn:${Aws.PARTITION}:lambda:${this.region}:764866452798:layer:ghostscript-arm64:${GHOSTSCRIPT_ARM64_LAYER_VERSION}`,
    );

    const generateThumbnailDlq = new Queue(this, "GenerateThumbnailDlq", {
      enforceSSL: true,
    });

    const generateThumbnailFn = new NodejsFunction(
      this,
      "GenerateThumbnailFunction",
      {
        functionName: `${NAMING_PREFIX}-generate-thumbnail`,
        entry: join(__dirname, "../../lambda/generate-thumbnail/index.ts"),
        handler: "handler",
        timeout: Duration.minutes(3),
        memorySize: 1536,
        ephemeralStorageSize: Size.mebibytes(2048),
        architecture: Architecture.ARM_64,
        layers: [ghostscriptLayer],
        environment: {
          DATA_BUCKET_NAME: dataBucket.bucketName,
          DISTRIBUTION_ID_PARAMETER_NAME,
        },
        onFailure: new SqsDestination(generateThumbnailDlq),
      },
    );
    // Reads the source PDF and writes the thumbnail, both under objects/*;
    // reads+writes manifest.json (thumbnailKey only) - no delete access anywhere.
    dataBucket.grantRead(generateThumbnailFn, `${OBJECTS_PREFIX}*`);
    dataBucket.grantPut(generateThumbnailFn, `${OBJECTS_PREFIX}*`);
    dataBucket.grantRead(generateThumbnailFn, MANIFEST_KEY);
    dataBucket.grantPut(generateThumbnailFn, MANIFEST_KEY);
    // Only needed to invalidate a regenerated thumbnail's CloudFront path
    // (docs/thumbnail-regenerate-design.md decision 5).
    this.grantDistributionAccess(generateThumbnailFn);

    // Updates a confirmed PDF's title/tags/description in manifest.json (see
    // docs/update-metadata-design.md). It only ever rewrites the manifest -
    // no access to the PDFs, CloudFront or SSM - plus (see docs/thumbnail-
    // regenerate-design.md decision 3) permission to invoke generate-thumbnail
    // when a request asks to regenerate the thumbnail.
    const updateMetadataFn = new NodejsFunction(
      this,
      "UpdateMetadataFunction",
      {
        functionName: `${NAMING_PREFIX}-update-metadata`,
        entry: join(__dirname, "../../lambda/update-metadata/index.ts"),
        handler: "handler",
        timeout: Duration.seconds(10),
        memorySize: 256,
        environment: {
          DATA_BUCKET_NAME: dataBucket.bucketName,
          GENERATE_THUMBNAIL_FUNCTION_NAME: generateThumbnailFn.functionName,
        },
      },
    );
    dataBucket.grantRead(updateMetadataFn, MANIFEST_KEY);
    dataBucket.grantPut(updateMetadataFn, MANIFEST_KEY);
    // Fire-and-forget invoke only (decision 3) - no S3/manifest access needed.
    generateThumbnailFn.grantInvoke(updateMetadataFn);
    const updateMetadataFunctionUrl = updateMetadataFn.addFunctionUrl({
      authType: FunctionUrlAuthType.AWS_IAM,
    });

    const updateManifestDlq = new Queue(this, "UpdateManifestDlq", {
      enforceSSL: true,
    });

    const updateManifestFn = new NodejsFunction(
      this,
      "UpdateManifestFunction",
      {
        functionName: `${NAMING_PREFIX}-update-manifest`,
        entry: join(__dirname, "../../lambda/update-manifest/index.ts"),
        handler: "handler",
        timeout: Duration.seconds(10),
        memorySize: 256,
        environment: {
          DATA_BUCKET_NAME: dataBucket.bucketName,
          GENERATE_THUMBNAIL_FUNCTION_NAME: generateThumbnailFn.functionName,
        },
        // S3 notifications invoke Lambda asynchronously; route failures (after
        // Lambda's built-in retries) to a DLQ instead of silently dropping them.
        onFailure: new SqsDestination(updateManifestDlq),
      },
    );
    dataBucket.grantRead(updateManifestFn, `${OBJECTS_PREFIX}*`); // HeadObject
    dataBucket.grantRead(updateManifestFn, MANIFEST_KEY);
    dataBucket.grantPut(updateManifestFn, MANIFEST_KEY);
    // Fire-and-forget invoke only (decision 2) - no S3/manifest access needed.
    generateThumbnailFn.grantInvoke(updateManifestFn);

    dataBucket.addEventNotification(
      EventType.OBJECT_CREATED_PUT,
      new LambdaDestination(updateManifestFn),
      { prefix: OBJECTS_PREFIX, suffix: ".pdf" },
    );

    // Manual maintenance only (`aws lambda invoke`) - no schedule/trigger.
    // update-manifest's S3 event is the real confirmation path; this just
    // backstops rare misses, and stale pending entries are otherwise
    // harmless (see docs/pdf-distribution-design.md section 5).
    const cleanupPendingFn = new NodejsFunction(
      this,
      "CleanupPendingFunction",
      {
        functionName: `${NAMING_PREFIX}-cleanup-pending`,
        entry: join(__dirname, "../../lambda/cleanup-pending/index.ts"),
        handler: "handler",
        timeout: Duration.seconds(30),
        memorySize: 256,
        environment: {
          DATA_BUCKET_NAME: dataBucket.bucketName,
        },
      },
    );
    dataBucket.grantRead(cleanupPendingFn, `${OBJECTS_PREFIX}*`); // HeadObject
    dataBucket.grantRead(cleanupPendingFn, MANIFEST_KEY);
    dataBucket.grantPut(cleanupPendingFn, MANIFEST_KEY);

    const webOrigin = S3BucketOrigin.withOriginAccessControl(webBucket);
    const dataOrigin = S3BucketOrigin.withOriginAccessControl(dataBucket);
    // FunctionUrlOrigin.withOriginAccessControl signs each CloudFront->Lambda
    // request with SigV4 on the distribution's behalf, and also grants the
    // matching lambda:InvokeFunctionUrl permission scoped to this specific
    // distribution automatically - no manual addPermission call needed (see
    // docs/upload-ui-design.md decision 2).
    const issueUploadUrlOrigin = FunctionUrlOrigin.withOriginAccessControl(
      issueUploadUrlFunctionUrl,
    );
    const deletePdfOrigin =
      FunctionUrlOrigin.withOriginAccessControl(deletePdfFunctionUrl);
    const updateMetadataOrigin = FunctionUrlOrigin.withOriginAccessControl(
      updateMetadataFunctionUrl,
    );

    const webCachePolicy = new CachePolicy(this, "WebCachePolicy", {
      cachePolicyName: `${NAMING_PREFIX}-web`,
      comment: "Short TTL for the static site so redeploys show up quickly.",
      defaultTtl: Duration.minutes(5),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.hours(1),
    });

    const objectsCachePolicy = new CachePolicy(this, "ObjectsCachePolicy", {
      cachePolicyName: `${NAMING_PREFIX}-objects`,
      // PDFs live at random, content-addressed keys and are never overwritten
      // (see docs/pdf-distribution-design.md section 2), so cache them for as
      // long as CloudFront allows.
      comment: "Long TTL: objects/*.pdf keys are immutable.",
      defaultTtl: Duration.days(365),
      minTtl: Duration.days(365),
      maxTtl: Duration.days(365),
    });

    const adminEmail = normalizeEmail(props.adminEmail);
    if (!/^[^\s@]+@[^\s@]+$/.test(adminEmail)) {
      // Not echoed: this ends up in the public CI log.
      throw new Error("adminEmail must be an email address");
    }

    // Emails the one-time login codes and checks them (see
    // docs/login-design.md). lambda/auth is its only client.
    const userPool = new UserPool(this, "UserPool", {
      userPoolName: NAMING_PREFIX,
      // The lowest plan with passwordless login.
      featurePlan: FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: false,
      // The address is the username itself, not an alias for a generated one:
      // answering a login challenge takes the username, not an alias.
      signInAliases: { username: true },
      // `password` can't be left out here, but the administrator is created
      // without one, so only the emailed code works.
      signInPolicy: {
        allowedFirstAuthFactors: { password: true, emailOtp: true },
      },
      accountRecovery: AccountRecovery.NONE,
      email: UserPoolEmail.withSES({
        sesRegion: this.region,
        fromEmail: adminEmail,
        fromName: "Parchiva",
      }),
      // Holds nothing but the administrator, recreated from props.
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const cfnUserPool = userPool.node.defaultChild as CfnUserPool;
    cfnUserPool.emailAuthenticationSubject = "Parchiva の確認コード";
    cfnUserPool.emailAuthenticationMessage =
      "Parchiva の確認コード: {####}<br><br>心当たりがない場合は、このメールを無視してください。";

    new CfnUserPoolUser(this, "AdminUser", {
      userPoolId: userPool.userPoolId,
      username: adminEmail,
      userAttributes: [
        { name: "email", value: adminEmail },
        { name: "email_verified", value: "true" },
      ],
      // No invitation mail.
      messageAction: "SUPPRESS",
    });

    // The secret keeps anyone but lambda/auth from starting a login with this
    // client. It also signs the session cookies, which saves storing and
    // rotating a second secret.
    const userPoolClient = new CfnUserPoolClient(this, "UserPoolClient", {
      userPoolId: userPool.userPoolId,
      generateSecret: true,
      explicitAuthFlows: ["ALLOW_USER_AUTH"],
      preventUserExistenceErrors: "ENABLED",
    });

    const authFn = new NodejsFunction(this, "AuthFunction", {
      functionName: `${NAMING_PREFIX}-auth`,
      entry: join(__dirname, "../../lambda/auth/index.ts"),
      handler: "handler",
      timeout: Duration.seconds(10),
      memorySize: 256,
      environment: {
        USER_POOL_CLIENT_ID: userPoolClient.ref,
        USER_POOL_CLIENT_SECRET: userPoolClient.attrClientSecret,
        ADMIN_EMAIL: adminEmail,
      },
    });
    const authOrigin = FunctionUrlOrigin.withOriginAccessControl(
      authFn.addFunctionUrl({ authType: FunctionUrlAuthType.AWS_IAM }),
    );

    // objects/* is behind the site's login like everything else (see
    // docs/pdf-distribution-design.md section 11). It used to be left off it
    // (section 10) so an external, cross-origin viewer could fetch() PDFs;
    // now that the viewer (viewer/, served at /viewer/) is on this same
    // origin, the browser sends the session cookie with its fetch(),
    // <img> thumbnails and download links, and no CORS response
    // headers or OPTIONS preflight handling are needed either.

    // Site-wide login check: covers every viewer-facing path (the web listing
    // and viewer, manifest.json, objects/* and the /api/* endpoints). Runs on
    // viewer-request, so it's checked on every request, including ones that
    // would otherwise be served straight from the CloudFront cache.
    //
    // viewer-auth-function.js is loaded as source (not compiled) because
    // cdk.json always runs this app via ts-node against cdk/bin - if that
    // ever changes to run compiled output instead, this readFileSync path
    // would need to move too.
    const basicAuthValue = Buffer.from(
      `${props.basicAuthUsername}:${props.basicAuthPassword}`,
    ).toString("base64");
    const viewerAuthFunctionCode = Object.entries({
      __BASIC_AUTH_VALUE__: basicAuthValue,
      __SESSION_SIGNING_KEY__: userPoolClient.attrClientSecret,
      __SESSION_SUBJECT__: sessionSubject(adminEmail),
      __SESSION_COOKIE__: SESSION_COOKIE,
    }).reduce(
      (code, [placeholder, value]) => code.split(placeholder).join(value),
      readFileSync(join(__dirname, "viewer-auth-function.js"), "utf-8"),
    );
    const viewerAuthFunction = new CloudFrontFunction(
      this,
      "ViewerAuthFunction",
      {
        functionName: `${NAMING_PREFIX}-viewer-auth`,
        code: FunctionCode.fromInline(viewerAuthFunctionCode),
        runtime: FunctionRuntime.JS_2_0,
      },
    );

    // Every behavior must be built through this helper rather than attaching
    // functionAssociations by hand, so none can be left off the login check
    // by accident.
    const withViewerAuth = (behavior: BehaviorOptions): BehaviorOptions => ({
      ...behavior,
      functionAssociations: [
        {
          function: viewerAuthFunction,
          eventType: FunctionEventType.VIEWER_REQUEST,
        },
      ],
    });

    // A same-origin JSON POST API backed by a Lambda Function URL behind the
    // site's login (used by /api/upload-url, /api/delete-pdf and
    // /api/update-metadata), or the login itself (/auth/*).
    const apiBehavior = (origin: IOrigin): BehaviorOptions =>
      withViewerAuth({
        origin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Every other behavior defaults to GET/HEAD-only; these must allow
        // POST or CloudFront rejects the request before it ever reaches the
        // Lambda.
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        // Forwards the JSON body's Content-Type etc. to the Lambda origin.
        // Excludes Host specifically because this is a custom origin - a
        // custom origin must keep receiving its own hostname, not the
        // viewer's *.cloudfront.net Host header.
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      });

    const distribution = new Distribution(this, "Distribution", {
      comment: NAMING_PREFIX,
      // Without this, requests to the bare domain (empty S3 key) 403 instead
      // of serving the static site's listing page.
      defaultRootObject: "index.html",
      defaultBehavior: withViewerAuth({
        origin: webOrigin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: webCachePolicy,
      }),
      additionalBehaviors: {
        [`${OBJECTS_PREFIX}*`]: withViewerAuth({
          origin: dataOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: objectsCachePolicy,
        }),
        [MANIFEST_KEY]: withViewerAuth({
          origin: dataOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          // Managed policy with TTLs forced to 0, so manifest.json updates
          // (new uploads, pending->confirmed) show up immediately.
          cachePolicy: CachePolicy.CACHING_DISABLED,
        }),
        // Lets the browser upload UI (web/upload.js) call issue-upload-url
        // without AWS credentials of its own: same-origin request behind the
        // site's login, proxied to the Function URL via the OAC
        // origin above (see docs/upload-ui-design.md decisions 1-2).
        "/api/upload-url": apiBehavior(issueUploadUrlOrigin),
        // Lets the browser list UI (web/app.js) delete a PDF - same pattern as
        // /api/upload-url (see docs/delete-pdf-design.md decision 1).
        "/api/delete-pdf": apiBehavior(deletePdfOrigin),
        // Lets the browser list UI edit a PDF's title/tags/description (see
        // docs/update-metadata-design.md decision 1).
        "/api/update-metadata": apiBehavior(updateMetadataOrigin),
        // The login itself; viewer-auth-function.js lets these through.
        "/auth/*": apiBehavior(authOrigin),
      },
    });

    // Since aws-cdk-lib 2.273.0, FunctionUrlOrigin.withOriginAccessControl
    // (used for the Lambda origins above) grants CloudFront both
    // lambda:InvokeFunctionUrl and lambda:InvokeFunction itself - the latter
    // became necessary in October 2025 (see "Using the AWS_IAM auth type" at
    // https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html), without
    // which CloudFront's otherwise-correctly-signed requests get rejected
    // with a generic 403 Forbidden before the function's code ever runs. A
    // manual CfnPermission for lambda:InvokeFunction used to be needed here
    // as a workaround for older CDK versions; keeping it now would just
    // duplicate the grant CDK already makes.

    // Lets the browser upload UI (web/upload.js) PUT directly to a presigned
    // URL (see docs/upload-ui-design.md decision 3). This PUT bypasses
    // CloudFront entirely (same as the CLI's `curl -T`), so it can only be
    // allowed via the bucket's own native CORS config - CloudFront's
    // objectsCorsPolicy above is a separate, GET/HEAD-only response headers
    // policy that doesn't apply to this direct-to-S3 path.
    //
    // The site is served from the distribution's default *.cloudfront.net
    // domain (issue #111), which only exists once the distribution does - so
    // this is applied after it via PutBucketCors instead of the bucket's
    // `cors` prop, which would make DataBucket and Distribution depend on
    // each other.
    const dataBucketCorsCall = {
      service: "S3",
      action: "putBucketCors",
      parameters: {
        Bucket: dataBucket.bucketName,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedMethods: [HttpMethods.PUT],
              AllowedOrigins: [
                `https://${distribution.distributionDomainName}`,
              ],
              AllowedHeaders: ["content-type"],
            },
          ],
        },
      },
      physicalResourceId: PhysicalResourceId.of("data-bucket-cors"),
    };
    new AwsCustomResource(this, "DataBucketCors", {
      onCreate: dataBucketCorsCall,
      onUpdate: dataBucketCorsCall,
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: [dataBucket.bucketArn],
      }),
    });

    // delete-pdf and generate-thumbnail read this at runtime (see
    // DISTRIBUTION_ID_PARAMETER_NAME in config.ts for why it can't be passed
    // in directly).
    new StringParameter(this, "DistributionIdParameter", {
      parameterName: DISTRIBUTION_ID_PARAMETER_NAME,
      stringValue: distribution.distributionId,
      description:
        "CloudFront distribution ID, read by delete-pdf and generate-thumbnail to invalidate cached objects.",
    });

    new CfnOutput(this, "DistributionDomainName", {
      value: distribution.distributionDomainName,
      description: "The site's domain: open https://<this>/ in a browser",
    });

    assertViewerBuilt();
    new BucketDeployment(this, "WebDeployment", {
      sources: [Source.asset(WEB_DIR)],
      destinationBucket: webBucket,
      // The web cache policy's TTL is short (5min) but invalidating on every
      // deploy means an operator sees their own changes immediately. Scoped
      // to just the deployed web/ paths (not "/*") so this never touches
      // objects/*, which is deliberately cached for 365 days as immutable.
      distribution,
      distributionPaths: webInvalidationPaths(),
    });
  }

  // Grants a function permission to invalidate this stack's one distribution
  // and to read its ID from SSM (see docs/delete-pdf-design.md decision 3 for
  // why the ID can't be passed in directly: a function that's itself an
  // origin of the distribution would create a circular stack dependency).
  // distribution/* is scoped to this account, which has a single
  // distribution. Shared by delete-pdf and generate-thumbnail (docs/
  // thumbnail-regenerate-design.md decision 5).
  private grantDistributionAccess(fn: NodejsFunction): void {
    fn.addToRolePolicy(
      new PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: [
          `arn:${Aws.PARTITION}:cloudfront::${this.account}:distribution/*`,
        ],
      }),
    );
    fn.addToRolePolicy(
      new PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:${Aws.PARTITION}:ssm:${this.region}:${this.account}:parameter${DISTRIBUTION_ID_PARAMETER_NAME}`,
        ],
      }),
    );
  }
}
