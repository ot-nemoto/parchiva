import { createHash, createHmac } from "node:crypto";

export const SESSION_COOKIE = "__Host-parchiva-session";
export const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 24 * 60 * 60;

/** Lowercased and trimmed, so the same address always compares equal. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Who a session belongs to, as signed into its token. A hash, so the
 * administrator's address isn't in the CloudFront Function's code. Changing
 * the administrator changes this, which ends every existing session.
 */
export function sessionSubject(email: string): string {
  return createHash("sha256").update(normalizeEmail(email)).digest("hex");
}

/** The session token checked by cdk/lib/viewer-auth-function.js - keep the two in step. */
export function createSessionToken(
  signingKey: string,
  subject: string,
  expiresAt: number,
): string {
  const signature = createHmac("sha256", signingKey)
    .update(`parchiva-session.v1.${expiresAt}.${subject}`)
    .digest("base64url");
  return `v1.${expiresAt}.${signature}`;
}

// The __Host- prefix makes browsers insist on Secure, Path=/ and no Domain.
const COOKIE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

export function sessionCookie(
  signingKey: string,
  subject: string,
  nowMs: number,
): string {
  const expiresAt = Math.floor(nowMs / 1000) + SESSION_SECONDS;
  const token = createSessionToken(signingKey, subject, expiresAt);
  return `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_SECONDS}; ${COOKIE_ATTRIBUTES}`;
}

export const CLEAR_SESSION_COOKIE = `${SESSION_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
