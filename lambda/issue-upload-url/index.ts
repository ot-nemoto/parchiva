import { randomBytes } from "node:crypto";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";

const DATA_BUCKET_NAME = process.env.DATA_BUCKET_NAME;
if (!DATA_BUCKET_NAME) {
  throw new Error("DATA_BUCKET_NAME environment variable is required");
}

const MANIFEST_KEY = "manifest.json";
const MAX_TITLE_LENGTH = 200;
const UPLOAD_URL_EXPIRES_IN_SECONDS = 900;
const MAX_MANIFEST_WRITE_ATTEMPTS = 5;

const s3 = new S3Client({});

interface UploadRequest {
  title: string;
  attributes: Record<string, unknown>;
}

interface ManifestEntry {
  id: string;
  key: string;
  title: string;
  attributes: Record<string, unknown>;
  status: "pending" | "confirmed";
  contentType: "application/pdf";
  createdAt: string;
}

interface Manifest {
  version: 1;
  items: ManifestEntry[];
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

  const { title, attributes } = parsed as Record<string, unknown>;

  if (typeof title !== "string" || title.trim().length === 0) {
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

function isPreconditionFailed(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "PreconditionFailed"
  );
}

async function getManifest(): Promise<{ manifest: Manifest; etag: string }> {
  const result = await s3.send(
    new GetObjectCommand({ Bucket: DATA_BUCKET_NAME, Key: MANIFEST_KEY }),
  );
  const body = await result.Body?.transformToString("utf-8");
  if (!body || !result.ETag) {
    throw new Error("manifest.json is missing a body or ETag");
  }
  return { manifest: JSON.parse(body) as Manifest, etag: result.ETag };
}

async function appendPendingEntry(entry: ManifestEntry): Promise<void> {
  for (let attempt = 1; attempt <= MAX_MANIFEST_WRITE_ATTEMPTS; attempt++) {
    const { manifest, etag } = await getManifest();
    manifest.items.push(entry);

    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: DATA_BUCKET_NAME,
          Key: MANIFEST_KEY,
          Body: JSON.stringify(manifest),
          ContentType: "application/json",
          IfMatch: etag,
        }),
      );
      return;
    } catch (error) {
      const isLastAttempt = attempt === MAX_MANIFEST_WRITE_ATTEMPTS;
      if (!isPreconditionFailed(error) || isLastAttempt) {
        throw error;
      }
      // Someone else wrote manifest.json between our GET and PUT (ETag mismatch); retry with a fresh copy.
    }
  }
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  let request: UploadRequest;
  try {
    request = parseRequestBody(event);
  } catch (error) {
    if (error instanceof ValidationError) {
      return jsonResponse(400, { message: error.message });
    }
    throw error;
  }

  const id = randomBytes(16).toString("hex");
  const key = `objects/${id}.pdf`;

  const entry: ManifestEntry = {
    id,
    key,
    title: request.title,
    attributes: request.attributes,
    status: "pending",
    contentType: "application/pdf",
    createdAt: new Date().toISOString(),
  };

  await appendPendingEntry(entry);

  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: DATA_BUCKET_NAME,
      Key: key,
      ContentType: "application/pdf",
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
};
