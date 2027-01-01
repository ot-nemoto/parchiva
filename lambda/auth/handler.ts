import { createHmac, randomBytes } from "node:crypto";
import {
  type CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
} from "@aws-sdk/client-cognito-identity-provider";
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
import {
  CLEAR_SESSION_COOKIE,
  normalizeEmail,
  sessionCookie,
  sessionSubject,
} from "./session";

export interface AuthDeps {
  cognito: CognitoIdentityProviderClient;
  clientId: string;
  /** Also the key that signs session cookies (see docs/login-design.md). */
  clientSecret: string;
  /** The only address that can log in. */
  adminEmail: string;
  now?: () => number;
}

const RATE_LIMIT_ERRORS = new Set([
  "LimitExceededException",
  "TooManyFailedAttemptsException",
  "TooManyRequestsException",
]);

// What Cognito throws for a wrong or expired code or session.
const REJECTED_CODE_ERRORS = new Set([
  "CodeMismatchException",
  "ExpiredCodeException",
  "InvalidParameterException",
  "NotAuthorizedException",
]);

const MAX_SESSION_LENGTH = 2048;

function requireString(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, `${name} is required`);
  }
  return value.trim();
}

function toHttpError(error: unknown): unknown {
  if (error instanceof Error && RATE_LIMIT_ERRORS.has(error.name)) {
    return new HttpError(
      429,
      "試行回数が多すぎます。時間をおいてからもう一度お試しください。",
    );
  }
  return error;
}

/**
 * The login endpoints, called by web/login.js:
 *   POST /auth/start  { email }         -> { session }, and a code by email
 *   POST /auth/verify { session, code } -> sets the session cookie
 *   POST /auth/logout {}                -> clears it
 */
export function createHandler(deps: AuthDeps) {
  const adminEmail = normalizeEmail(deps.adminEmail);
  const now = deps.now ?? Date.now;
  const secretHash = createHmac("sha256", deps.clientSecret)
    .update(adminEmail + deps.clientId)
    .digest("base64");

  async function start(body: Record<string, unknown>) {
    if (normalizeEmail(requireString(body, "email")) !== adminEmail) {
      // Same answer as for the administrator, so this can't be used to find
      // out which address is registered. The made-up session fails in verify.
      return jsonResponse(200, {
        session: randomBytes(720).toString("base64url"),
      });
    }

    const result = await deps.cognito.send(
      new InitiateAuthCommand({
        AuthFlow: "USER_AUTH",
        ClientId: deps.clientId,
        AuthParameters: {
          USERNAME: adminEmail,
          PREFERRED_CHALLENGE: "EMAIL_OTP",
          SECRET_HASH: secretHash,
        },
      }),
    );
    if (result.ChallengeName !== "EMAIL_OTP" || !result.Session) {
      throw new Error(`unexpected challenge: ${result.ChallengeName}`);
    }
    return jsonResponse(200, { session: result.Session });
  }

  async function verify(body: Record<string, unknown>) {
    const session = requireString(body, "session");
    const code = requireString(body, "code");
    const rejected = new HttpError(
      401,
      "確認コードが違うか、期限が切れています。",
    );
    if (!/^[0-9]{4,10}$/.test(code) || session.length > MAX_SESSION_LENGTH) {
      throw rejected;
    }

    try {
      const result = await deps.cognito.send(
        new RespondToAuthChallengeCommand({
          ChallengeName: "EMAIL_OTP",
          ClientId: deps.clientId,
          Session: session,
          // Always the administrator, never a name taken from the request.
          ChallengeResponses: {
            USERNAME: adminEmail,
            EMAIL_OTP_CODE: code,
            SECRET_HASH: secretHash,
          },
        }),
      );
      // A further challenge instead of tokens means the login isn't complete.
      if (!result.AuthenticationResult?.AccessToken) {
        throw rejected;
      }
    } catch (error) {
      if (error instanceof Error && REJECTED_CODE_ERRORS.has(error.name)) {
        console.warn("login rejected:", error.name);
        throw rejected;
      }
      throw error;
    }

    return withCookie(
      sessionCookie(deps.clientSecret, sessionSubject(adminEmail), now()),
    );
  }

  function withCookie(cookie: string): APIGatewayProxyResultV2 {
    return {
      statusCode: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
      cookies: [cookie],
      body: "{}",
    };
  }

  return async (
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyResultV2> => {
    try {
      const body = parseJsonPost(event);
      switch (event.rawPath) {
        case "/auth/start":
          return await start(body);
        case "/auth/verify":
          return await verify(body);
        case "/auth/logout":
          return withCookie(CLEAR_SESSION_COOKIE);
        default:
          throw new HttpError(404, "not found");
      }
    } catch (error) {
      return toErrorResponse(toHttpError(error));
    }
  };
}
