import { HttpError } from "./http";

// The tag/description limits are mirrored in web/common.js (used for the
// upload and edit forms' maxlength); keep the two in sync.
export const MAX_TITLE_LENGTH = 200;
export const MAX_TAG_LENGTH = 50;
export const MAX_TAG_COUNT = 50;
export const MAX_DESCRIPTION_LENGTH = 2000;

const ENTRY_ID_PATTERN = /^[0-9a-f]{32}$/;

export function parseEntryId(value: unknown): string {
  if (typeof value !== "string" || !ENTRY_ID_PATTERN.test(value)) {
    throw new HttpError(400, "id must be a 32-character hex string");
  }
  return value;
}

/** Trims; must be a string of 1..MAX_TITLE_LENGTH characters. */
export function parseTitle(value: unknown): string {
  const title = typeof value === "string" ? value.trim() : value;
  if (typeof title !== "string" || title.length === 0) {
    throw new HttpError(400, "title is required");
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new HttpError(
      400,
      `title must be at most ${MAX_TITLE_LENGTH} characters`,
    );
  }
  return title;
}

/**
 * An array of strings; each is trimmed (empty ones dropped, at most
 * MAX_TAG_LENGTH characters) and duplicates are removed keeping the first, up
 * to MAX_TAG_COUNT tags.
 */
export function parseTags(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new HttpError(400, "tags must be an array of strings");
  }
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new HttpError(400, "tags must be an array of strings");
    }
    const tag = item.trim();
    if (tag === "") {
      continue;
    }
    if (tag.length > MAX_TAG_LENGTH) {
      // Names the tag: it may be an old one (e.g. set via the CLI, which has no
      // limit) that's being re-validated along with the rest of the array.
      throw new HttpError(
        400,
        `each tag must be at most ${MAX_TAG_LENGTH} characters (too long: "${tag.slice(0, 20)}...")`,
      );
    }
    if (!tags.includes(tag)) {
      tags.push(tag);
    }
  }
  if (tags.length > MAX_TAG_COUNT) {
    throw new HttpError(400, `at most ${MAX_TAG_COUNT} tags are allowed`);
  }
  return tags;
}

/** Trims; must be a string of at most MAX_DESCRIPTION_LENGTH characters. */
export function parseDescription(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "description must be a string");
  }
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new HttpError(
      400,
      `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
    );
  }
  return description;
}
