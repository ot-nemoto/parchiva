import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "./http";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TAG_COUNT,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  parseDescription,
  parseEntryId,
  parseTags,
  parseTitle,
} from "./validation";

function assertRejects(fn: () => unknown, message?: string) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 400);
    if (message) {
      assert.equal(error.message, message);
    }
    return true;
  });
}

test("parseEntryId accepts only 32 lowercase hex characters", () => {
  assert.equal(parseEntryId("a".repeat(32)), "a".repeat(32));
  for (const bad of [
    "A".repeat(32),
    "a".repeat(31),
    "a".repeat(33),
    "g".repeat(32),
    5,
    null,
    undefined,
  ]) {
    assertRejects(() => parseEntryId(bad));
  }
});

test("parseTitle trims and enforces 1..MAX_TITLE_LENGTH (messages match issue-upload-url's)", () => {
  assert.equal(parseTitle("  t  "), "t");
  assert.equal(
    parseTitle("x".repeat(MAX_TITLE_LENGTH)).length,
    MAX_TITLE_LENGTH,
  );
  assertRejects(() => parseTitle(""), "title is required");
  assertRejects(() => parseTitle("   "), "title is required");
  assertRejects(() => parseTitle(null), "title is required");
  assertRejects(() => parseTitle(5), "title is required");
  assertRejects(
    () => parseTitle("x".repeat(MAX_TITLE_LENGTH + 1)),
    `title must be at most ${MAX_TITLE_LENGTH} characters`,
  );
});

test("parseTags trims, drops empties, removes duplicates keeping the first, and enforces the limits", () => {
  assert.deepEqual(parseTags([" a ", "", "b", "a", "  ", "c"]), [
    "a",
    "b",
    "c",
  ]);
  assert.deepEqual(parseTags([]), []);
  assert.equal(parseTags(["x".repeat(MAX_TAG_LENGTH)]).length, 1);
  assertRejects(() => parseTags(["x".repeat(MAX_TAG_LENGTH + 1)]));
  assertRejects(() => parseTags(["x".repeat(MAX_TAG_LENGTH + 1)]));
  // The message names the offending tag (it may be an old one being re-validated).
  assert.throws(
    () => parseTags(["ok", `${"long-".repeat(20)}`]),
    /too long: "long-long-long-long-\.\.\."/,
  );
  assertRejects(() => parseTags("a"));
  assertRejects(() => parseTags(null));
  assertRejects(() => parseTags(["a", 1]));
  const many = Array.from({ length: MAX_TAG_COUNT + 1 }, (_, i) => `t${i}`);
  assert.equal(parseTags(many.slice(0, MAX_TAG_COUNT)).length, MAX_TAG_COUNT);
  assertRejects(() => parseTags(many));
  // Duplicates and empties don't count toward the limit.
  assert.equal(
    parseTags([...many.slice(0, MAX_TAG_COUNT), "t0", ""]).length,
    MAX_TAG_COUNT,
  );
});

test("parseDescription trims and enforces MAX_DESCRIPTION_LENGTH", () => {
  assert.equal(parseDescription("  d  "), "d");
  assert.equal(parseDescription("   "), "");
  assert.equal(
    parseDescription("d".repeat(MAX_DESCRIPTION_LENGTH)).length,
    MAX_DESCRIPTION_LENGTH,
  );
  assertRejects(() => parseDescription("d".repeat(MAX_DESCRIPTION_LENGTH + 1)));
  assertRejects(() => parseDescription(null));
  assertRejects(() => parseDescription(5));
});
