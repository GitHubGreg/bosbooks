/** A Google Cloud service account's JSON key, for Google Workspace sending (#1489). Safe for client and server. */
export type ServiceAccountKey = {
  clientEmail: string;
  /** The numeric client ID the Admin console's domain-wide delegation asks for, when the key has it. */
  clientId: string | null;
  privateKeyId: string | null;
  privateKeyPem: string;
};

/**
 * Reads a service account's JSON key file (Google Cloud → IAM → Service accounts → Keys → JSON).
 * Returns what's wrong with it instead, without repeating any of its contents.
 */
export function parseServiceAccountKey(
  raw: string | null | undefined,
): { key: ServiceAccountKey } | { error: string } {
  const text = (raw ?? "").trim();
  if (!text) return { error: "no Google service account key" };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return {
      error: "the Google service account key isn't JSON: paste the whole key file Google downloads",
    };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json))
    return { error: "the Google service account key isn't a JSON key file" };
  const k = json as Record<string, unknown>;
  if (k.type !== "service_account")
    return {
      error:
        'the Google key isn\'t a service account key (its "type" should be "service_account"): create a JSON key for a service account',
    };
  const clientEmail = typeof k.client_email === "string" ? k.client_email.trim() : "";
  const privateKeyPem = typeof k.private_key === "string" ? k.private_key : "";
  if (!clientEmail) return { error: 'the Google service account key has no "client_email"' };
  if (!/-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/.test(privateKeyPem))
    return { error: 'the Google service account key has no "private_key"' };
  const clientId =
    typeof k.client_id === "string" && k.client_id.trim() ? k.client_id.trim() : null;
  const privateKeyId =
    typeof k.private_key_id === "string" && k.private_key_id.trim()
      ? k.private_key_id.trim()
      : null;
  return { key: { clientEmail, clientId, privateKeyId, privateKeyPem } };
}
