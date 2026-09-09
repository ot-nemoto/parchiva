import { randomBytes } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";
import { OBJECTS_PREFIX, PDF_CONTENT_TYPE } from "../../cdk/lib/config";
import { requireEnv } from "../common/env";
import { type ManifestEntry, updateManifest } from "../common/manifest";

const DATA_BUCKET_NAME = requireEnv("DATA_BUCKET_NAME");

const MAX_TITLE_LENGTH = 200;
const UPLOAD_URL_EXPIRES_IN_SECONDS = 900;

const s3 = new S3Client({});

interface UploadRequest {
  title: string;
  attributes: Record<string, unknown>;
}

class ValidationError extends Error {}

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function parseRequestBody(event: APIGatewayProxyEventV2): UploadRequest {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf-8")
    : (event.body ?? "");

  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    throw new ValidationError("body must be valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new ValidationError("body must be a JSON object");
  }

  const { title: rawTitle, attributes } = parsed as Record<string, unknown>;
  const title = typeof rawTitle === "string" ? rawTitle.trim() : rawTitle;

  if (typeof title !== "string" || title.length === 0) {
    throw new ValidationError("title is required");
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new ValidationError(
      `title must be at most ${MAX_TITLE_LENGTH} characters`,
    );
  }
  if (
    attributes !== undefined &&
    (typeof attributes !== "object" ||
      attributes === null ||
      Array.isArray(attributes))
  ) {
    throw new ValidationError("attributes must be an object");
  }

  return {
    title,
    attributes: (attributes as Record<string, unknown> | undefined) ?? {},
  };
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  try {
    return await handleRequest(event);
  } catch (error) {
    if (error instanceof ValidationError) {
      return jsonResponse(400, { message: error.message });
    }
    console.error(error);
    return jsonResponse(500, { message: "internal server error" });
  }
};

async function handleRequest(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const request = parseRequestBody(event);

  const id = randomBytes(16).toString("hex");
  const key = `${OBJECTS_PREFIX}${id}.pdf`;

  const entry: ManifestEntry = {
    id,
    key,
    title: request.title,
    attributes: request.attributes,
    status: "pending",
    contentType: PDF_CONTENT_TYPE,
    createdAt: new Date().toISOString(),
  };

  await updateManifest(s3, DATA_BUCKET_NAME, (manifest) => {
    manifest.items.push(entry);
  });

  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: DATA_BUCKET_NAME,
      Key: key,
      ContentType: PDF_CONTENT_TYPE,
    }),
    {
      expiresIn: UPLOAD_URL_EXPIRES_IN_SECONDS,
    },
  );

  return jsonResponse(200, {
    id,
    key,
    uploadUrl,
    expiresIn: UPLOAD_URL_EXPIRES_IN_SECONDS,
  });
}
