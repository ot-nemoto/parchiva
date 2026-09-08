import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const EXPECTED_CREDENTIALS = Buffer.from("test-user:test-password").toString(
  "base64",
);

function loadHandler(): (event: unknown) => unknown {
  const source = readFileSync(
    join(__dirname, "../lib/basic-auth-function.js"),
    "utf-8",
  ).replace("__BASIC_AUTH_VALUE__", EXPECTED_CREDENTIALS);
  const context = vm.createContext({});
  vm.runInContext(`${source}\nthis.handler = handler;`, context);
  return context.handler;
}

function makeEvent(authorizationValue?: string) {
  return {
    request: {
      headers:
        authorizationValue === undefined
          ? {}
          : { authorization: { value: authorizationValue } },
    },
  };
}

test("no Authorization header: 401", () => {
  const handler = loadHandler();
  const result = handler(makeEvent()) as { statusCode: number };
  assert.equal(result.statusCode, 401);
});

test("correct credentials: passes the request through unchanged", () => {
  const handler = loadHandler();
  const event = makeEvent(`Basic ${EXPECTED_CREDENTIALS}`);
  const result = handler(event);
  assert.equal(result, event.request);
});

test("scheme is case-insensitive per RFC 7235 ('basic' lowercase still works)", () => {
  const handler = loadHandler();
  const event = makeEvent(`basic ${EXPECTED_CREDENTIALS}`);
  const result = handler(event);
  assert.equal(result, event.request);
});

test("wrong credentials (same length): 401", () => {
  const handler = loadHandler();
  const wrongSameLength = Buffer.from("test-user:wrong-password").toString(
    "base64",
  );
  assert.equal(
    wrongSameLength.length,
    EXPECTED_CREDENTIALS.length,
    "test fixture should keep lengths equal to also exercise the equal-length comparison path",
  );
  const result = handler(makeEvent(`Basic ${wrongSameLength}`)) as {
    statusCode: number;
  };
  assert.equal(result.statusCode, 401);
});

test("wrong credentials (different length): 401", () => {
  const handler = loadHandler();
  const result = handler(makeEvent("Basic dG9vc2hvcnQ=")) as {
    statusCode: number;
  };
  assert.equal(result.statusCode, 401);
});

test("wrong scheme (e.g. Bearer): 401", () => {
  const handler = loadHandler();
  const result = handler(makeEvent(`Bearer ${EXPECTED_CREDENTIALS}`)) as {
    statusCode: number;
  };
  assert.equal(result.statusCode, 401);
});

test("401 response includes a WWW-Authenticate challenge", () => {
  const handler = loadHandler();
  const result = handler(makeEvent()) as {
    headers: Record<string, { value: string }>;
  };
  assert.match(result.headers["www-authenticate"].value, /^Basic realm=/);
});
