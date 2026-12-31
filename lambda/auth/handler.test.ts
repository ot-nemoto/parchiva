import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { makeJsonPostEvent } from "../common/test-support";
import { createHandler } from "./handler";
import { createSessionToken, SESSION_COOKIE, sessionSubject } from "./session";

const ADMIN = "admin@example.com";
const NOW = 1_800_000_000_000;
const SECRET_HASH = createHmac("sha256", "client-secret")
  .update(`${ADMIN}client-id`)
  .digest("base64");

type Command = { constructor: { name: string }; input: unknown };

function setUp(respond: (command: Command) => unknown = () => ({})) {
  const commands: Command[] = [];
  const handler = createHandler({
    cognito: {
      send: async (command: Command) => {
        commands.push(command);
        return respond(command);
      },
    } as unknown as CognitoIdentityProviderClient,
    clientId: "client-id",
    clientSecret: "client-secret",
    adminEmail: "Admin@Example.com",
    now: () => NOW,
  });
  const post = async (path: string, payload: unknown, method = "POST") => {
    const event = makeJsonPostEvent(payload, { method });
    event.rawPath = path;
    const result = (await handler(event)) as APIGatewayProxyStructuredResultV2;
    return { ...result, json: JSON.parse(result.body ?? "{}") };
  };
  return { commands, post };
}

function cognitoError(name: string) {
  return () => {
    throw Object.assign(new Error(name), { name });
  };
}

test("start: asks Cognito to email the administrator a code", async () => {
  const { commands, post } = setUp(() => ({
    ChallengeName: "EMAIL_OTP",
    Session: "cognito-session",
  }));

  const result = await post("/auth/start", { email: " ADMIN@example.com " });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json, { session: "cognito-session" });
  assert.deepEqual(
    commands.map((c) => c.input),
    [
      {
        AuthFlow: "USER_AUTH",
        ClientId: "client-id",
        AuthParameters: {
          USERNAME: ADMIN,
          PREFERRED_CHALLENGE: "EMAIL_OTP",
          SECRET_HASH,
        },
      },
    ],
  );
});

test("start: another address gets the same kind of answer, but no email", async () => {
  const { commands, post } = setUp();

  const result = await post("/auth/start", { email: "other@example.com" });

  assert.equal(result.statusCode, 200);
  assert.deepEqual(Object.keys(result.json), ["session"]);
  assert.ok(result.json.session.length > 100);
  assert.equal(commands.length, 0);
});

test("start: a challenge other than an emailed code is a 500", async () => {
  const { post } = setUp(() => ({
    ChallengeName: "SELECT_CHALLENGE",
    Session: "s",
  }));
  assert.equal((await post("/auth/start", { email: ADMIN })).statusCode, 500);
});

test("verify: the right code sets a 30-day session cookie", async () => {
  const { commands, post } = setUp(() => ({
    AuthenticationResult: { AccessToken: "token" },
  }));

  const result = await post("/auth/verify", {
    session: "cognito-session",
    code: "12345678",
    // Ignored: the login is always the administrator's.
    email: "other@example.com",
  });

  assert.equal(result.statusCode, 200);
  assert.equal(result.body, "{}", "no Cognito tokens reach the browser");
  const token = createSessionToken(
    "client-secret",
    sessionSubject(ADMIN),
    NOW / 1000 + 2_592_000,
  );
  assert.deepEqual(result.cookies, [
    `${SESSION_COOKIE}=${token}; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax`,
  ]);
  assert.deepEqual(commands[0].input, {
    ChallengeName: "EMAIL_OTP",
    ClientId: "client-id",
    Session: "cognito-session",
    ChallengeResponses: {
      USERNAME: ADMIN,
      EMAIL_OTP_CODE: "12345678",
      SECRET_HASH,
    },
  });
});

test("verify: a further challenge instead of tokens is not a login", async () => {
  const { post } = setUp(() => ({ ChallengeName: "SMS_MFA", Session: "s" }));
  const result = await post("/auth/verify", { session: "s", code: "12345678" });
  assert.equal(result.statusCode, 401);
  assert.equal(result.cookies, undefined);
});

for (const [name, statusCode] of [
  ["CodeMismatchException", 401],
  ["ExpiredCodeException", 401],
  ["NotAuthorizedException", 401],
  ["InvalidParameterException", 401],
  ["TooManyFailedAttemptsException", 429],
  ["TooManyRequestsException", 429],
  ["LimitExceededException", 429],
  ["InternalErrorException", 500],
] as const) {
  test(`verify: ${name} is a ${statusCode}, without a cookie`, async () => {
    const { post } = setUp(cognitoError(name));
    const result = await post("/auth/verify", {
      session: "s",
      code: "12345678",
    });
    assert.equal(result.statusCode, statusCode);
    assert.equal(result.cookies, undefined);
  });
}

for (const payload of [
  { session: "s", code: "abc" },
  { session: "s", code: "123" },
  { session: "x".repeat(2049), code: "12345678" },
]) {
  test(`verify: never asks Cognito about code ${payload.code} with a ${payload.session.length}-character session`, async () => {
    const { commands, post } = setUp();
    assert.equal((await post("/auth/verify", payload)).statusCode, 401);
    assert.equal(commands.length, 0);
  });
}

test("missing or non-string fields are a 400", async () => {
  const { post } = setUp();
  for (const [path, payload] of [
    ["/auth/start", {}],
    ["/auth/start", { email: { $ne: "" } }],
    ["/auth/verify", { session: "s" }],
    ["/auth/verify", { code: "12345678" }],
  ] as const) {
    assert.equal((await post(path, payload)).statusCode, 400);
  }
});

test("logout clears the cookie", async () => {
  const result = await setUp().post("/auth/logout", {});
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.cookies, [
    `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
  ]);
});

test("unknown paths are a 404 and non-POST a 405", async () => {
  const { post } = setUp();
  assert.equal((await post("/auth/other", {})).statusCode, 404);
  assert.equal((await post("/auth/logout", {}, "GET")).statusCode, 405);
});
