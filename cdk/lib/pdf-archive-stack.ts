import { join } from "node:path";
import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { FunctionUrlAuthType } from "aws-cdk-lib/aws-lambda";
import { SqsDestination } from "aws-cdk-lib/aws-lambda-destinations";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  EventType,
} from "aws-cdk-lib/aws-s3";
import { LambdaDestination } from "aws-cdk-lib/aws-s3-notifications";
import { Queue } from "aws-cdk-lib/aws-sqs";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { MANIFEST_KEY, NAMING_PREFIX, OBJECTS_PREFIX } from "./config";

const INITIAL_MANIFEST = JSON.stringify({ version: 1, items: [] });

export class PdfArchiveStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const dataBucket = new Bucket(this, "DataBucket", {
      bucketName: `${NAMING_PREFIX}-data-${this.account}-${this.region}`,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Holds original PDFs; never let a stack update/destroy delete real data.
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new Bucket(this, "WebBucket", {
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

    // AWS_IAM auth: only SigV4-signed requests (AWS CLI/SDK) can call this; no public UI.
    issueUploadUrlFn.addFunctionUrl({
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
        },
        // S3 notifications invoke Lambda asynchronously; route failures (after
        // Lambda's built-in retries) to a DLQ instead of silently dropping them.
        onFailure: new SqsDestination(updateManifestDlq),
      },
    );
    dataBucket.grantRead(updateManifestFn, `${OBJECTS_PREFIX}*`); // HeadObject
    dataBucket.grantRead(updateManifestFn, MANIFEST_KEY);
    dataBucket.grantPut(updateManifestFn, MANIFEST_KEY);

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
  }
}
