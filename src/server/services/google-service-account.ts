/**
 * Google Workspace sending through the Gmail API with a service account (Settings → Email →
 * "Google Workspace", EMAIL_PROVIDER=gmail; #1489).
 *
 * The service account signs a JWT (RS256, Web Crypto) for the send-only `gmail.send` scope and, with
 * domain-wide delegation, acts as the From address's user. Google's SMTP server would need the full
 * `https://mail.google.com/` scope for the same thing, which can also read mail.
 *
 * The key's own `token_uri` is ignored: the signed assertion only ever goes to Google's token
 * endpoint, so a pasted key can't point BosBooks at another host.
 */

import type { ServiceAccountKey } from "../../shared/google-service-account-key";
import { sha256Hex } from "../security/passwords";

export { parseServiceAccountKey } from "../../shared/google-service-account-key";
export type { ServiceAccountKey } from "../../shared/google-service-account-key";

export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_SEND_URL =
  "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media";

/** Refresh a cached access token this long before Google says it expires. */
const TOKEN_REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CACHED_TOKENS = 50;

const base64Url = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----[\s\S]*$/, "")
    .replaceAll(/\s+/g, "");
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(body, "base64"),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error(
      "the Google service account key's private key can't be read. Create a new JSON key and save it in Settings → Email",
    );
  }
}

/** The signed JWT assertion that asks Google for a token to send as `subject` (RFC 7523). */
export async function signServiceAccountAssertion(
  key: ServiceAccountKey,
  subject: string,
  now = Date.now(),
): Promise<string> {
  const iat = Math.floor(now / 1000);
  const encoder = new TextEncoder();
  const header = {
    alg: "RS256",
    typ: "JWT",
    ...(key.privateKeyId ? { kid: key.privateKeyId } : {}),
  };
  const claims = {
    iss: key.clientEmail,
    sub: subject,
    scope: GMAIL_SEND_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat,
    exp: iat + 3600,
  };
  const input = `${base64Url(encoder.encode(JSON.stringify(header)))}.${base64Url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await importPrivateKey(key.privateKeyPem),
    encoder.encode(input),
  );
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/**
 * Access tokens by the credentials that earned them: the service account, a digest of its private key
 * and the user it sends as. A pasted key that only copies another business's `client_email` never gets
 * that business's token.
 */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Test hook: forget cached access tokens. */
export function clearGmailTokenCache(): void {
  tokenCache.clear();
}

const clip = (s: string) =>
  s
    .replaceAll(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 300);

/** What to do about the token endpoint's answer (developers.google.com/identity/protocols/oauth2/service-account#error-codes). */
function tokenErrorMessage(
  key: ServiceAccountKey,
  subject: string,
  error: string,
  description: string,
): string {
  const delegation = `In the Google Admin console (Security → Access and data control → API controls → Domain-wide delegation), add the service account's client ID${key.clientId ? ` ${key.clientId}` : ""} with the scope ${GMAIL_SEND_SCOPE}. A new delegation can take up to 24 hours to apply`;
  if (error === "unauthorized_client")
    return `the service account isn't allowed to send as ${subject}. ${delegation}`;
  if (error === "access_denied")
    return `the service account's domain-wide delegation doesn't include ${GMAIL_SEND_SCOPE}. ${delegation}`;
  // Google says the same ("Not a valid email or user ID.") for an unknown sender and an unknown service account.
  if (error === "invalid_grant" && /email|user id/i.test(description))
    return `Google doesn't know ${subject} or the service account ${key.clientEmail}. The From address must be a Workspace user's own address (not an alias or a group), and the service account must still exist in Google Cloud`;
  if (error === "invalid_grant")
    return `Google refused the service account key (${clip(description) || error}). It may have been deleted or disabled: create a new JSON key and save it in Settings → Email`;
  return `Google refused the service account (${clip(error)}${description ? `: ${clip(description)}` : ""})`;
}

/** An access token for sending as `subject`, cached until a minute before it expires. */
export async function gmailAccessToken(
  key: ServiceAccountKey,
  subject: string,
  now = Date.now(),
): Promise<string> {
  const cacheKey = `${key.clientEmail}\n${sha256Hex(key.privateKeyPem)}\n${subject.toLowerCase()}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.token;

  const assertion = await signServiceAccountAssertion(key, subject, now);
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const token = typeof json.access_token === "string" ? json.access_token : "";
  if (!res.ok || !token) {
    const error = typeof json.error === "string" ? json.error : `HTTP ${res.status}`;
    const description = typeof json.error_description === "string" ? json.error_description : "";
    throw new Error(tokenErrorMessage(key, subject, error, description));
  }
  const seconds = Number(json.expires_in);
  const lifetimeMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
  if (tokenCache.size >= MAX_CACHED_TOKENS) tokenCache.clear();
  tokenCache.set(cacheKey, { token, expiresAt: now + lifetimeMs - TOKEN_REFRESH_SKEW_MS });
  return token;
}

/** What to do about a Gmail API error (`{ error: { code, message, status, errors: [{ reason }] } }`). */
export function gmailErrorMessage(status: number, body: string): string {
  let message = "";
  let reason = "";
  try {
    const parsed = JSON.parse(body) as { error?: Record<string, unknown> };
    const err = parsed.error ?? {};
    message = typeof err.message === "string" ? err.message : "";
    const errors = Array.isArray(err.errors) ? (err.errors as Record<string, unknown>[]) : [];
    reason =
      (typeof errors[0]?.reason === "string" ? errors[0].reason : "") ||
      (typeof err.status === "string" ? err.status : "");
  } catch {
    message = body;
  }
  if (
    /accessNotConfigured|SERVICE_DISABLED/i.test(reason) ||
    /has not been used in project|is disabled/i.test(message)
  )
    return "the Gmail API is turned off in the service account's Google Cloud project. Turn it on (APIs & Services → Library → Gmail API) and try again";
  if (/mail service not enabled/i.test(message))
    return "the From address's user has no Gmail. Give that user a Google Workspace license with Gmail, or send from another user";
  return clip(message) || `HTTP ${status}`;
}
