import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { S3Client } from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

const ssm = new SSMClient({});
const distributionIdParameterName = requireEnv(
  "DISTRIBUTION_ID_PARAMETER_NAME",
);

// The distribution ID can't be passed in directly (it would make the stack
// circular: this function is the distribution's /api/delete-pdf origin - see
// docs/delete-pdf-design.md decision 3), so it's read from SSM. Deletes are
// rare, so it's read on every call rather than cached: a cached ID would go
// stale (and make every delete fail at the invalidation) if the distribution
// were ever recreated while this execution environment is still warm.
async function getDistributionId(): Promise<string> {
  const result = await ssm.send(
    new GetParameterCommand({ Name: distributionIdParameterName }),
  );
  const value = result.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter ${distributionIdParameterName} is empty`);
  }
  return value;
}

export const handler = createHandler({
  s3: new S3Client({}),
  cloudfront: new CloudFrontClient({}),
  bucket: requireEnv("DATA_BUCKET_NAME"),
  getDistributionId,
});
