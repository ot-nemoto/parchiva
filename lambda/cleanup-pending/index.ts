import { S3Client } from "@aws-sdk/client-s3";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

export const handler = createHandler(
  new S3Client({}),
  requireEnv("DATA_BUCKET_NAME"),
);
