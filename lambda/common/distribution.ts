import {
  type CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import { GetParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";

/**
 * Reads the CloudFront distribution ID from SSM. Callers that are themselves
 * the distribution's origin (delete-pdf, generate-thumbnail) can't take the ID
 * as a constructor/env value instead, since CDK would make the stack circular
 * (see docs/delete-pdf-design.md decision 3). Read on every call rather than
 * cached: a cached ID would go stale (and make the caller's invalidation fail)
 * if the distribution were ever recreated while its execution environment is
 * still warm.
 */
export async function getDistributionId(
  ssm: SSMClient,
  parameterName: string,
): Promise<string> {
  const result = await ssm.send(
    new GetParameterCommand({ Name: parameterName }),
  );
  const value = result.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter ${parameterName} is empty`);
  }
  return value;
}

/**
 * Invalidates the given paths on a CloudFront distribution. Shared by
 * delete-pdf and generate-thumbnail (docs/thumbnail-regenerate-design.md
 * decision 4), both of which need it after overwriting/removing an
 * objects/* file that's otherwise cached for a year.
 */
export async function invalidateCloudFrontPaths(
  cloudfront: CloudFrontClient,
  distributionId: string,
  callerReference: string,
  paths: string[],
): Promise<void> {
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: callerReference,
        Paths: { Quantity: paths.length, Items: paths },
      },
    }),
  );
}
