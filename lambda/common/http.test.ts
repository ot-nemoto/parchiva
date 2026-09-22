import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, parseJsonPost } from "./http";
import { makeJsonPostEvent } from "./test-support";

function rejectionOf(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${error}`);
    return error;
  }
  assert.fail("expected an HttpError");
}

test("returns the parsed body of a valid JSON POST", () => {
  assert.deepEqual(parseJsonPost(makeJsonPostEvent({ id: "x", n: 1 })), {
    id: "x",
    n: 1,
  });
});

test("accepts a content-type with parameters (any case) and a base64-encoded body", () => {
  const body = Buffer.from(JSON.stringify({ a: 1 })).toString("base64");

  const parsed = parseJsonPost(
    makeJsonPostEvent(null, {
      body,
      isBase64Encoded: true,
      headers: { "content-type": "Application/JSON; charset=utf-8" },
    }),
  );

  assert.deepEqual(parsed, { a: 1 });
});

test("hashes the raw bytes, so multi-byte characters work", () => {
  assert.deepEqual(parseJsonPost(makeJsonPostEvent({ title: "日本語" })), {
    title: "日本語",
  });
});

for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
  test(`${method} is a 405`, () => {
    const error = rejectionOf(() =>
      parseJsonPost(makeJsonPostEvent({}, { method })),
    );
    assert.equal(error.statusCode, 405);
  });
}

for (const contentType of [
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data; boundary=x",
  "application/jsonx",
]) {
  test(`content-type ${contentType} is a 415`, () => {
    const error = rejectionOf(() =>
      parseJsonPost(
        makeJsonPostEvent({}, { headers: { "content-type": contentType } }),
      ),
    );
    assert.equal(error.statusCode, 415);
  });
}

test("a missing content-type is a 415", () => {
  const event = makeJsonPostEvent({});
  delete event.headers["content-type"];
  assert.equal(rejectionOf(() => parseJsonPost(event)).statusCode, 415);
});

for (const [label, sha256] of [
  ["missing", null],
  ["wrong", "0".repeat(64)],
  ["uppercase", "A".repeat(64)],
] as const) {
  test(`a ${label} x-amz-content-sha256 is a 400`, () => {
    const error = rejectionOf(() =>
      parseJsonPost(makeJsonPostEvent({}, { sha256 })),
    );
    assert.equal(error.statusCode, 400);
  });
}

for (const [label, body] of [
  ["invalid JSON", "not json"],
  ["a JSON array", "[1]"],
  ["a JSON string", '"x"'],
  ["JSON null", "null"],
] as const) {
  test(`${label} is a 400`, () => {
    const error = rejectionOf(() =>
      parseJsonPost(makeJsonPostEvent(null, { body })),
    );
    assert.equal(error.statusCode, 400);
  });
}
