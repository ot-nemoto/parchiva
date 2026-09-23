import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";
import { getDistributionId } from "../common/distribution";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

const ssm = new SSMClient({});
const distributionIdParameterName = requireEnv(
  "DISTRIBUTION_ID_PARAMETER_NAME",
);

export const handler = createHandler({
  s3: new S3Client({}),
  cloudfront: new CloudFrontClient({}),
  bucket: requireEnv("DATA_BUCKET_NAME"),
  getDistributionId: () => getDistributionId(ssm, distributionIdParameterName),
});
