import {
  InvocationType,
  InvokeCommand,
  type LambdaClient,
} from "@aws-sdk/client-lambda";
import type { S3Client } from "@aws-sdk/client-s3";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";
import {
  HttpError,
  jsonResponse,
  parseJsonPost,
  toErrorResponse,
} from "../common/http";
import { type ManifestEntry, updateManifest } from "../common/manifest";
import {
  parseDescription,
  parseEntryId,
  parseTags,
  parseTitle,
} from "../common/validation";

export interface UpdateMetadataDependencies {
  s3: S3Client;
  lambda: LambdaClient;
  bucket: string;
  generateThumbnailFunctionName: string;
}

interface Updates {
  title?: string;
  tags?: string[];
  description?: string;
}

interface ParsedRequest {
  updates: Updates;
  /** See docs/thumbnail-regenerate-design.md decision 2. */
  regenerateThumbnail: boolean;
}

interface UpdateResult {
  id: string;
  title: string;
  tags: string[];
  description: string;
}

/**
 * A field is "specified" when its key is present in the body (a present value
 * must then be valid - null is not); omitted fields are left unchanged.
 * Any other keys in the body are ignored (nothing else is ever read from it).
 */
function parseRequestBody(body: Record<string, unknown>): ParsedRequest {
  const updates: Updates = {};
  if (Object.hasOwn(body, "title")) {
    updates.title = parseTitle(body.title);
  }
  if (Object.hasOwn(body, "tags")) {
    updates.tags = parseTags(body.tags);
  }
  if (Object.hasOwn(body, "description")) {
    updates.description = parseDescription(body.description);
  }
  let regenerateThumbnail = false;
  if (Object.hasOwn(body, "regenerateThumbnail")) {
    if (body.regenerateThumbnail !== true) {
      throw new HttpError(400, "regenerateThumbnail must be true if specified");
    }
    regenerateThumbnail = true;
  }
  if (Object.keys(updates).length === 0 && !regenerateThumbnail) {
    throw new HttpError(
      400,
      "at least one of title, tags, description, regenerateThumbnail is required",
    );
  }
  return { updates, regenerateThumbnail };
}

/** manifest.json is hand-editable, so `attributes` isn't guaranteed to be an object. */
function attributesOf(entry: ManifestEntry): Record<string, unknown> | null {
  const { attributes } = entry as { attributes: unknown };
  return typeof attributes === "object" &&
    attributes !== null &&
    !Array.isArray(attributes)
    ? (attributes as Record<string, unknown>)
    : null;
}

/**
 * Sets `attributes[key]` to `value`, or removes the key when `value` is
 * undefined (an empty tags array / description means "no such attribute",
 * matching how uploads omit them). Only this key is touched, so any other
 * attribute (category, publishedDate, hand-added ones) is preserved.
 * Returns whether anything changed.
 */
function setAttribute(
  entry: ManifestEntry,
  key: string,
  value: string[] | string | undefined,
): boolean {
  const attributes = attributesOf(entry);
  if (value === undefined) {
    if (attributes && Object.hasOwn(attributes, key)) {
      delete attributes[key];
      return true;
    }
    return false;
  }
  if (JSON.stringify(attributes?.[key]) === JSON.stringify(value)) {
    return false;
  }
  // A missing/null attributes is fine to replace (nothing is lost), but any
  // other non-object value (an array, a string, ...) is somebody's data, from
  // a hand edit gone wrong: writing a fresh object over it would silently
  // destroy it, so refuse and let it be fixed in manifest.json by hand.
  const raw = (entry as { attributes: unknown }).attributes;
  if (!attributes && raw !== undefined && raw !== null) {
    throw new HttpError(
      409,
      "the manifest entry's attributes is not an object; fix manifest.json by hand",
    );
  }
  if (attributes) {
    attributes[key] = value;
  } else {
    entry.attributes = { [key]: value };
  }
  return true;
}

/** Applies the updates to the entry in place; returns whether anything changed. */
function applyUpdates(entry: ManifestEntry, updates: Updates): boolean {
  let changed = false;
  if (updates.title !== undefined && entry.title !== updates.title) {
    entry.title = updates.title;
    changed = true;
  }
  if (updates.tags !== undefined) {
    const value = updates.tags.length > 0 ? updates.tags : undefined;
    changed = setAttribute(entry, "tags", value) || changed;
  }
  if (updates.description !== undefined) {
    const value = updates.description === "" ? undefined : updates.description;
    changed = setAttribute(entry, "description", value) || changed;
  }
  return changed;
}

function resultOf(entry: ManifestEntry): UpdateResult {
  const attributes = attributesOf(entry);
  const tags = attributes?.tags;
  const description = attributes?.description;
  return {
    id: entry.id,
    title: entry.title,
    tags: Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    description: typeof description === "string" ? description : "",
  };
}

/**
 * Updates a confirmed PDF's title / tags / description in manifest.json (see
 * docs/update-metadata-design.md). Everything - the existence and status
 * checks, the update itself, and the response - is decided inside the
 * `updateManifest` mutate callback: it re-runs against a fresh manifest on
 * every optimistic-lock conflict, so the last run is the one that reflects
 * (and reports) what was actually stored, even if another writer touched the
 * same entry, added entries, or deleted this one in the meantime.
 *
 * A request can also include `regenerateThumbnail: true` (see docs/thumbnail-
 * regenerate-design.md), independent of title/tags/description: once the
 * update above succeeds, generate-thumbnail is invoked asynchronously with
 * `force: true`. The response doesn't wait for (or reflect) that generation.
 *
 * Takes its client as a parameter (rather than a module-level global) so the
 * handler is directly testable against a fake.
 */
export function createHandler(deps: UpdateMetadataDependencies) {
  return async (
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyResultV2> => {
    try {
      return await handleRequest(deps, event);
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}

async function handleRequest(
  {
    s3,
    lambda,
    bucket,
    generateThumbnailFunctionName,
  }: UpdateMetadataDependencies,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const body = parseJsonPost(event);
  const id = parseEntryId(body.id);
  const { updates, regenerateThumbnail } = parseRequestBody(body);

  const outcome: { result?: UpdateResult } = {};
  await updateManifest(s3, bucket, (manifest) => {
    const entry = manifest.items.find((item) => item.id === id);
    if (!entry) {
      throw new HttpError(404, "no such pdf");
    }
    // A pending entry is mid-upload and isn't listed; status never goes back
    // from confirmed, so checking here on every retry is enough.
    if (entry.status !== "confirmed") {
      throw new HttpError(
        409,
        "pdf is not confirmed yet (its upload may still be in progress)",
      );
    }
    const changed = applyUpdates(entry, updates);
    outcome.result = resultOf(entry);
    // false skips the write, so saving unchanged values doesn't rewrite manifest.json.
    return changed;
  });

  if (!outcome.result) {
    throw new Error("updateManifest returned without running the mutation");
  }

  // Fire-and-forget, same pattern as update-manifest's own invoke after
  // confirmEntry (see docs/pdf-thumbnail-design.md decision 2): the metadata
  // update above already succeeded, so a failure here shouldn't fail the
  // request - it's logged and left for a retry via the button, or the DLQ if
  // generate-thumbnail itself fails after accepting the invoke.
  if (regenerateThumbnail) {
    try {
      await lambda.send(
        new InvokeCommand({
          FunctionName: generateThumbnailFunctionName,
          InvocationType: InvocationType.Event,
          Payload: JSON.stringify({ id, force: true }),
        }),
      );
    } catch (error) {
      console.error("failed to invoke generate-thumbnail", error);
    }
  }

  return jsonResponse(200, outcome.result);
}
