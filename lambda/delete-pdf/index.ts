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
// docs/delete-pdf-design.md decision 3), so it's read from SSM on first use
// and cached for the life of the execution environment.
let distributionId: Promise<string> | undefined;
function getDistributionId(): Promise<string> {
  distributionId ??= ssm
    .send(new GetParameterCommand({ Name: distributionIdParameterName }))
    .then((result) => {
      const value = result.Parameter?.Value;
      if (!value) {
        throw new Error(
          `SSM parameter ${distributionIdParameterName} is empty`,
        );
      }
      return value;
    })
    .catch((error) => {
      distributionId = undefined; // don't cache a failure
      throw error;
    });
  return distributionId;
}

export const handler = createHandler({
  s3: new S3Client({}),
  cloudfront: new CloudFrontClient({}),
  bucket: requireEnv("DATA_BUCKET_NAME"),
  getDistributionId,
});
