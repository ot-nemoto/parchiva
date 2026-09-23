import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";
import { getDistributionId } from "../common/distribution";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

const execFileAsync = promisify(execFile);
const ssm = new SSMClient({});
const distributionIdParameterName = requireEnv(
  "DISTRIBUTION_ID_PARAMETER_NAME",
);

// The shelfio/ghostscript-lambda-layer Lambda Layer mounts the gs binary
// here (see docs/pdf-thumbnail-design.md decision 1).
const GS_BINARY = "/opt/bin/gs";

// -r48: see docs/pdf-thumbnail-design.md decision 6 for why (sized for the
// ~96px list thumbnail, not a full-resolution render). -dSAFER is Ghostscript's
// default since 9.50, but is named explicitly here because this processes
// PDFs uploaded by (i.e. untrusted relative to) this Lambda.
async function rasterize(inputPath: string, outputPath: string): Promise<void> {
  await execFileAsync(GS_BINARY, [
    "-dBATCH",
    "-dNOPAUSE",
    "-dQUIET",
    "-dSAFER",
    "-sDEVICE=jpeg",
    "-dJPEGQ=80",
    "-r48",
    "-dFirstPage=1",
    "-dLastPage=1",
    "-dUseCropBox",
    "-o",
    outputPath,
    inputPath,
  ]);
}

export const handler = createHandler({
  s3: new S3Client({}),
  cloudfront: new CloudFrontClient({}),
  bucket: requireEnv("DATA_BUCKET_NAME"),
  rasterize,
  getDistributionId: () => getDistributionId(ssm, distributionIdParameterName),
});
