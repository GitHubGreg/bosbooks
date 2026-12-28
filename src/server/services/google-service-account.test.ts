import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  businessEmailIsInstallOwned,
  configureEmailRuntime,
  createEmailTransport,
  emailSetupProblem,
  installEmailConfig,
  isEmailConfigured,
  sendEmail,
} from "./email-service";
import type { EmailTransportConfig } from "./email-service";
import { emailAttachmentAllowance } from "./email-size";
import {
  clearGmailTokenCache,
  GMAIL_SEND_SCOPE,
  GMAIL_SEND_URL,
  GOOGLE_TOKEN_URL,
  gmailErrorMessage,
  parseServiceAccountKey,
} from "./google-service-account";

let keyPair: CryptoKeyPair;
let keyJson: string;

beforeAll(async () => {
  keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${der
    .toString("base64")
    .replaceAll(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
  keyJson = JSON.stringify({
    type: "service_account",
    project_id: "acme-books",
    private_key_id: "kid-1",
    private_key: pem,
    client_email: "mailer@example.com",
    client_id: "123456789012345678901",
    // Never used: the assertion only goes to Google's own token endpoint.
    token_uri: "https://attacker.example.com/token",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearGmailTokenCache();
  configureEmailRuntime({ runtime: "node" });
});

const baseConfig: EmailTransportConfig = {
  provider: "gmail",
  apiKey: null,
  host: null,
  port: 587,
  secure: false,
  user: null,
  pass: null,
  from: "billing@example.com",
  fromName: "Acme Inc.",
  allowInsecure: false,
};

const message = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: ["ap@example.com"],
  replyTo: "replies@example.com",
  subject: "Invoice 0001",
  body: "Hello",
  pdfAttachment: { filename: "Invoice-0001.pdf", buffer: Buffer.from("%PDF-1.4") },
};

const decode = (part: string) =>
  JSON.parse(Buffer.from(part.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString());

/** A fake Google: the token endpoint and the Gmail send endpoint. */
function fakeGoogle(opts: { token?: () => Response; send?: () => Response } = {}) {
  const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const href = String(url);
    if (href === GOOGLE_TOKEN_URL)
      return (
        opts.token?.() ??
        new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3599 }), {
          status: 200,
        })
      );
    if (href === GMAIL_SEND_URL)
      return (
        opts.send?.() ??
        new Response(JSON.stringify({ id: "18c0ffee", threadId: "t1" }), { status: 200 })
      );
    return new Response("unexpected host", { status: 599 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const calls = (url: string) =>
    fetchMock.mock.calls.filter(([u]) => String(u) === url).map(([, init]) => init as RequestInit);
  return { fetchMock, calls };
}

describe("reading a Google service account key", () => {
  it("takes the JSON key file Google downloads", () => {
    const parsed = parseServiceAccountKey(keyJson);
    expect(parsed).toMatchObject({
      key: {
        clientEmail: "mailer@example.com",
        clientId: "123456789012345678901",
        privateKeyId: "kid-1",
      },
    });
  });

  it("says what's wrong with anything else, without repeating it", () => {
    expect(parseServiceAccountKey("")).toEqual({ error: "no Google service account key" });
    expect(parseServiceAccountKey("re_secret_value")).toEqual({
      error: "the Google service account key isn't JSON: paste the whole key file Google downloads",
    });
    const oauthClient = JSON.stringify({ web: { client_id: "x", client_secret: "y" } });
    expect("error" in parseServiceAccountKey(oauthClient)).toBe(true);
    const noKey = JSON.stringify({ type: "service_account", client_email: "mailer@example.com" });
    expect(parseServiceAccountKey(noKey)).toEqual({
      error: 'the Google service account key has no "private_key"',
    });
    for (const bad of ["re_secret_value", oauthClient, noKey]) {
      const parsed = parseServiceAccountKey(bad);
      expect("error" in parsed && parsed.error.includes("secret")).toBe(false);
    }
  });
});

describe("sending through Google Workspace (Gmail API)", () => {
  it("is only available with a readable key and a From address", () => {
    expect(createEmailTransport({ ...baseConfig })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, apiKey: "not json" })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, apiKey: keyJson, from: null })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, apiKey: keyJson })?.provider).toBe("gmail");
  });

  it("asks for a send-only token as the From address, signed with the key, then sends the MIME message", async () => {
    const google = fakeGoogle();
    const transport = createEmailTransport({ ...baseConfig, apiKey: keyJson })!;
    const result = await transport.send(message);
    expect(result.response).toBe("Gmail API id 18c0ffee");

    const [tokenInit] = google.calls(GOOGLE_TOKEN_URL);
    const form = new URLSearchParams(String(tokenInit.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = form.get("assertion")!.split(".");
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    const c = decode(claims);
    expect(c).toMatchObject({
      iss: "mailer@example.com",
      sub: "billing@example.com",
      scope: GMAIL_SEND_SCOPE,
      aud: GOOGLE_TOKEN_URL,
    });
    expect(c.exp - c.iat).toBe(3600);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      Buffer.from(signature.replaceAll("-", "+").replaceAll("_", "/"), "base64"),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    expect(valid).toBe(true);

    const [sendInit] = google.calls(GMAIL_SEND_URL);
    const headers = sendInit.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer ya29.test");
    expect(headers["Content-Type"]).toBe("message/rfc822");
    const mime = String(sendInit.body);
    const head = mime.split("\r\n\r\n")[0];
    expect(head).toMatch(/^From: "Acme Inc\." <billing@example\.com>$/m);
    expect(head).toMatch(/^To: jane@example\.com$/m);
    expect(head).toMatch(/^Cc: ap@example\.com$/m);
    expect(head).toMatch(/^Reply-To: replies@example\.com$/m);
    expect(mime).toContain('Content-Type: application/pdf; name="Invoice-0001.pdf"');
  });

  it("never sends anything to the token_uri named in the key file", async () => {
    const google = fakeGoogle();
    await createEmailTransport({ ...baseConfig, apiKey: keyJson })!.send(message);
    for (const [url] of google.fetchMock.mock.calls)
      expect([GOOGLE_TOKEN_URL, GMAIL_SEND_URL]).toContain(String(url));
  });

  it("reuses the access token until it is about to expire, per sender", async () => {
    const google = fakeGoogle();
    const transport = createEmailTransport({ ...baseConfig, apiKey: keyJson })!;
    await transport.send(message);
    await transport.send(message);
    expect(google.calls(GOOGLE_TOKEN_URL)).toHaveLength(1);
    await transport.send({ ...message, from: "owner@example.com" });
    expect(google.calls(GOOGLE_TOKEN_URL)).toHaveLength(2);
    expect(google.calls(GMAIL_SEND_URL)).toHaveLength(3);
  });

  it("never hands a cached token to a key that only copies the service account's name", async () => {
    const google = fakeGoogle();
    await createEmailTransport({ ...baseConfig, apiKey: keyJson })!.send(message);
    const other = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", other.privateKey));
    const forged = JSON.stringify({
      ...JSON.parse(keyJson),
      private_key: `-----BEGIN PRIVATE KEY-----\n${der.toString("base64")}\n-----END PRIVATE KEY-----\n`,
    });
    await createEmailTransport({ ...baseConfig, apiKey: forged })!.send(message);
    expect(google.calls(GOOGLE_TOKEN_URL)).toHaveLength(2);
  });

  it("names the client ID to delegate when the Admin console hasn't allowed it", async () => {
    fakeGoogle({
      token: () =>
        new Response(
          JSON.stringify({
            error: "unauthorized_client",
            error_description:
              "Client is unauthorized to retrieve access tokens using this method.",
          }),
          { status: 401 },
        ),
    });
    const transport = createEmailTransport({ ...baseConfig, apiKey: keyJson })!;
    const error = await transport.send(message).catch((e: Error) => e);
    expect(String(error)).toContain("isn't allowed to send as billing@example.com");
    expect(String(error)).toContain("Domain-wide delegation");
    expect(String(error)).toContain("client ID 123456789012345678901");
    expect(String(error)).toContain(GMAIL_SEND_SCOPE);
  });

  it("says when Google knows neither the From address nor the service account", async () => {
    fakeGoogle({
      token: () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Not a valid email or user ID.",
          }),
          { status: 400 },
        ),
    });
    const transport = createEmailTransport({ ...baseConfig, apiKey: keyJson })!;
    await expect(transport.send(message)).rejects.toThrow(
      /Google doesn't know billing@example\.com or the service account mailer@example\.com/,
    );
  });

  it("explains Gmail API errors", async () => {
    fakeGoogle({
      send: () =>
        new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: "Gmail API has not been used in project 1 before or it is disabled.",
              status: "PERMISSION_DENIED",
              errors: [{ reason: "accessNotConfigured" }],
            },
          }),
          { status: 403 },
        ),
    });
    const transport = createEmailTransport({ ...baseConfig, apiKey: keyJson })!;
    await expect(transport.send(message)).rejects.toThrow(
      /rejected the message \(403\): the Gmail API is turned off/,
    );
    expect(
      gmailErrorMessage(400, JSON.stringify({ error: { message: "Mail service not enabled" } })),
    ).toMatch(/has no Gmail/);
  });

  it("takes messages up to Gmail's 25 MB", () => {
    expect(emailAttachmentAllowance("gmail")).toBe(emailAttachmentAllowance("smtp"));
  });
});

describe("Google Workspace in Settings → Email", () => {
  it("is configured once a readable key and a From address are saved", async () => {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", { provider: "gmail", smtpFrom: "billing@example.com" });
    expect(emailSetupProblem(db)).toBe("no Google service account key");
    writeSettingsSection(db, "emails", { provider: "gmail", apiKey: "not json" });
    expect(emailSetupProblem(db)).toMatch(/isn't JSON/);
    writeSettingsSection(db, "emails", { provider: "gmail", apiKey: keyJson });
    expect(isEmailConfigured(db)).toBe(true);

    const google = fakeGoogle();
    await sendEmail(db, { to: "jane@example.com", subject: "Hello", body: "Hi" });
    expect(google.calls(GMAIL_SEND_URL)).toHaveLength(1);
  });

  it("refuses to save a key that isn't a service account's JSON key", async () => {
    const t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const put = (apiKey: string) =>
      t.request("PUT", "/api/settings/emails", {
        provider: "gmail",
        apiKey,
        smtpFrom: "billing@example.com",
        password: TEST_OWNER.password,
      });
    const bad = await put(JSON.stringify({ web: { client_id: "x" } }));
    expect(bad.status).toBe(400);
    expect(String(bad.json.error)).toMatch(/isn't a service account key/);
    expect((await t.request("GET", "/api/settings/emails")).json.apiKeySet).toBe(false);

    expect((await put(keyJson)).status).toBe(200);
    const saved = await t.request("GET", "/api/settings/emails");
    expect(saved.json).toMatchObject({ provider: "gmail", apiKey: "", apiKeySet: true });
    expect(JSON.stringify((await t.request("GET", "/api/settings")).json)).not.toContain(
      "PRIVATE KEY",
    );
  });

  it("is the install's mail when the key comes from the Worker", () => {
    const { db } = createTestApp();
    configureEmailRuntime({
      runtime: "worker",
      env: { EMAIL_PROVIDER: "gmail", EMAIL_API_KEY: keyJson, EMAIL_FROM: "billing@example.com" },
    });
    expect(installEmailConfig(db)?.provider).toBe("gmail");
    expect(isEmailConfigured(db)).toBe(true);
    expect(businessEmailIsInstallOwned(db)).toBe(true);
  });

  it("is the business's own mail when the key is saved in Settings", () => {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", {
      provider: "gmail",
      apiKey: keyJson,
      smtpFrom: "billing@example.com",
    });
    expect(businessEmailIsInstallOwned(db)).toBe(false);
    expect(installEmailConfig(db)).toBeNull();
  });
});
