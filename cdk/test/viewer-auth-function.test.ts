import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import {
  createSessionToken,
  SESSION_COOKIE,
  sessionSubject,
} from "../../lambda/auth/session";
import { WEB_DIR } from "../lib/parchiva-stack";

const CREDENTIALS = Buffer.from("test-user:test-password").toString("base64");
const KEY = "test-signing-key";
const SUBJECT = sessionSubject("admin@example.com");
const SOURCE = readFileSync(
  join(__dirname, "../lib/viewer-auth-function.js"),
  "utf-8",
);

type Result = {
  uri?: string;
  statusCode?: number;
  headers: Record<string, { value: string }>;
};

const handler: (event: unknown) => Result = (() => {
  const source = SOURCE.replace("__BASIC_AUTH_VALUE__", CREDENTIALS)
    .replace("__SESSION_SIGNING_KEY__", KEY)
    .replace("__SESSION_SUBJECT__", SUBJECT)
    .replace("__SESSION_COOKIE__", SESSION_COOKIE);
  const context = vm.createContext({
    require: (name: string) => {
      assert.equal(name, "crypto");
      return nodeCrypto;
    },
  });
  vm.runInContext(`${source}\nthis.handler = handler;`, context);
  return context.handler;
})();

function run(
  uri: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    session?: string;
    querystring?: Record<string, unknown>;
  } = {},
): Result {
  return handler({
    request: {
      method: options.method ?? "GET",
      uri,
      querystring: options.querystring ?? {},
      headers: Object.fromEntries(
        Object.entries(options.headers ?? {}).map(([k, value]) => [
          k,
          { value },
        ]),
      ),
      cookies:
        options.session === undefined
          ? {}
          : { [SESSION_COOKIE]: { value: options.session } },
    },
  });
}

const nowSeconds = Math.floor(Date.now() / 1000);
const validToken = createSessionToken(KEY, SUBJECT, nowSeconds + 60);
const PAGE = { "sec-fetch-dest": "document" };

const PROTECTED_PATHS = [
  "/",
  "/index.html",
  "/upload.html",
  "/app.js",
  "/viewer/index.html",
  "/manifest.json",
  "/objects/abc.pdf",
  "/objects/abc.jpg",
  "/api/upload-url",
  "/api/delete-pdf",
  "/api/update-metadata",
  "/auth/other",
  "/login.html/",
  "/login.html/../manifest.json",
  "/auth/start/../../manifest.json",
  "/LOGIN.HTML",
  "//login.html",
];

for (const uri of PROTECTED_PATHS) {
  test(`${uri}: 401 without a login, let through with one`, () => {
    const denied = run(uri);
    assert.equal(denied.statusCode, 401);
    // Would pop up the browser's own dialog.
    assert.equal(denied.headers["www-authenticate"], undefined);
    assert.equal(denied.headers["cache-control"].value, "no-store");

    const allowed = run(uri, { session: validToken });
    assert.equal(allowed.statusCode, undefined);
    assert.equal(allowed.uri, uri);
  });
}

test("the login page and what it loads are public, and exist", () => {
  const files = [
    "/login.html",
    "/login.js",
    "/common.js",
    "/style.css",
    "/icon.svg",
    "/apple-touch-icon.png",
  ];
  for (const uri of files) {
    assert.equal(run(uri).statusCode, undefined, uri);
    assert.ok(existsSync(join(WEB_DIR, uri)), uri);
  }
  const html = readFileSync(join(WEB_DIR, "login.html"), "utf-8");
  for (const [, path] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.ok(files.includes(path.replace(/^\/?/, "/")), `not public: ${path}`);
  }
  for (const uri of ["/auth/start", "/auth/verify", "/auth/logout"]) {
    assert.equal(run(uri, { method: "POST" }).statusCode, undefined, uri);
  }
});

const badTokens: Record<string, string> = {
  empty: "",
  garbage: "garbage",
  expired: createSessionToken(KEY, SUBJECT, nowSeconds - 1),
  "signed with another key": createSessionToken(
    "other",
    SUBJECT,
    nowSeconds + 60,
  ),
  "for a former administrator": createSessionToken(
    KEY,
    sessionSubject("former@example.com"),
    nowSeconds + 60,
  ),
  "with a later expiry than signed": validToken.replace(
    String(nowSeconds + 60),
    String(nowSeconds + 6000),
  ),
  "without a signature": `v1.${nowSeconds + 60}.`,
  "with extra parts": `${validToken}.x`,
  "of another version": validToken.replace("v1", "v2"),
  "with a non-numeric expiry": createSessionToken(KEY, SUBJECT, Number.NaN),
};
for (const [name, session] of Object.entries(badTokens)) {
  test(`a session ${name} is rejected`, () => {
    assert.equal(run("/manifest.json", { session }).statusCode, 401);
  });
}

test("opening a page without a login goes to the login page, which knows the way back", () => {
  const result = run("/viewer/index.html", {
    headers: PAGE,
    querystring: {
      pdf: { value: "https%3A%2F%2Fexample.com%2Fobjects%2Fa.pdf" },
      n: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] },
    },
  });
  assert.equal(result.statusCode, 302);
  const location = new URL(result.headers.location.value, "https://x.test");
  assert.equal(location.pathname, "/login.html");
  assert.equal(
    location.searchParams.get("next"),
    "/viewer/index.html?pdf=https%3A%2F%2Fexample.com%2Fobjects%2Fa.pdf&n=1&n=2",
  );
});

test("a browser that sends no sec-fetch-dest is recognized by its accept header", () => {
  const headers = { accept: "text/html,application/xhtml+xml" };
  assert.equal(run("/", { headers }).statusCode, 302);
  assert.equal(run("/", { headers, method: "POST" }).statusCode, 401);
});

test("Basic Auth still works, scheme in any case", () => {
  for (const scheme of ["Basic", "basic"]) {
    const headers = { authorization: `${scheme} ${CREDENTIALS}` };
    assert.equal(run("/manifest.json", { headers }).statusCode, undefined);
  }
});

for (const authorization of [
  "",
  "Basic",
  `Bearer ${CREDENTIALS}`,
  `Basic ${CREDENTIALS}x`,
  `Basic ${Buffer.from("test-user:wrong-passwd").toString("base64")}`,
]) {
  test(`authorization "${authorization}" is rejected`, () => {
    const headers = { authorization };
    assert.equal(run("/manifest.json", { headers }).statusCode, 401);
  });
}

test("/basic-login asks for the Basic Auth credentials, then goes to the top page", () => {
  const asked = run("/basic-login", { headers: PAGE });
  assert.equal(asked.statusCode, 401);
  assert.match(asked.headers["www-authenticate"].value, /^Basic /);

  const headers = { ...PAGE, authorization: `Basic ${CREDENTIALS}` };
  const done = run("/basic-login", { headers });
  assert.equal(done.statusCode, 302);
  assert.equal(done.headers.location.value, "/");
});

test("fits CloudFront Functions' 10 KB limit with room for the filled-in values", () => {
  assert.ok(Buffer.byteLength(SOURCE) < 9_000);
});
