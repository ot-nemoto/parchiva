import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

export const handler = createHandler({
  s3: new S3Client({}),
  lambda: new LambdaClient({}),
  bucket: requireEnv("DATA_BUCKET_NAME"),
  generateThumbnailFunctionName: requireEnv("GENERATE_THUMBNAIL_FUNCTION_NAME"),
});
