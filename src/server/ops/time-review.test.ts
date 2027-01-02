// Read-only AI review of a client's unbilled time. Fictional data only.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { writeSettingsSection } from "../settings-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { configureTimeReviewModel } from "../ai/time-review";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureTimeReviewModel(null);
  for (const a of apps) a.close();
  apps = [];
});

let ipCounter = 0;
const nextIp = () => `10.93.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  writeSettingsSection(t.db, "ai", { provider: "cloudflare" });

  t.db
    .insert(schema.clients)
    .values({ sourceId: "c-acme", organization: "Acme Inc.", currencyCode: "USD", rawJson: {} })
    .run();
  t.db
    .insert(schema.clients)
    .values({ sourceId: "c-globex", organization: "Globex", currencyCode: "CAD", rawJson: {} })
    .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-web",
      title: "Website",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-store",
      title: "Store",
      clientSourceId: "c-globex",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "80",
      rawJson: {},
    })
    .run();

  const time = (sourceId: string, v: Partial<typeof schema.timeEntries.$inferInsert>) =>
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId,
        duration: 3600,
        startedAt: "2026-12-01T10:00:00",
        localStartedAt: "2026-12-01T10:00:00",
        isLogged: true,
        billable: true,
        clientSourceId: "c-acme",
        projectSourceId: "p-web",
        rawJson: {},
        ...v,
      })
      .run();

  time("te-1", {
    duration: 3000,
    note: "Asked the assistant to draft the client reply",
  });
  time("te-2", {
    duration: 3000,
    startedAt: "2026-12-02T10:00:00",
    localStartedAt: "2026-12-02T10:00:00",
    note: "Fixed the login bug",
  });
  time("te-billed", {
    billed: true,
    note: "Fixed the login bug last month",
    startedAt: "2026-11-20T10:00:00",
    localStartedAt: "2026-11-20T10:00:00",
  });
  time("te-globex", {
    clientSourceId: "c-globex",
    projectSourceId: "p-store",
    note: "Store work",
  });

  const post = async (cookie: string, body: unknown) => {
    const r = await t.app.request("https://books.example.com/api/time-entries/ai-review", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": nextIp(),
        "Content-Type": "application/json",
        Cookie: cookie,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  };

  return { t, ownerCookie, post };
}

describe("POST /api/time-entries/ai-review", () => {
  it("returns a complete report with programmatic totals and mapped entry ids", async () => {
    const { t, post, ownerCookie } = await setup();
    configureTimeReviewModel({
      async completeJson(prompt) {
        if (prompt.includes("wording and other")) {
          return {
            wording: [
              {
                entryId: "te-1",
                problematicWording: "Asked the assistant to draft the client reply",
                suggestedReplacement: "Drafted the client reply",
              },
              {
                entryId: "invented",
                problematicWording: "nope",
                suggestedReplacement: "nope",
              },
            ],
            other: [],
          };
        }
        return {
          duplicates: [
            {
              entryIds: ["te-2", "te-billed"],
              duplicatedContent: "Fixed the login bug",
              explanation: "The unbilled entry looks like last month's billed work.",
              assessment: "verify",
            },
          ],
          consolidations: [],
        };
      },
    });

    const res = await post(ownerCookie, { clientSourceId: "c-acme" });
    expect(res.status).toBe(200);
    expect(res.json.complete).toBe(true);
    expect(res.json.wording).toHaveLength(1);
    expect(res.json.wording[0].entry.sourceId).toBe("te-1");
    expect(res.json.wording[0].entry.date).toBe("2026-12-01");
    expect(res.json.duplicates[0].entries.map((e: { sourceId: string }) => e.sourceId)).toEqual([
      "te-2",
      "te-billed",
    ]);
    // 3000 + 3000 seconds = 1:40, not two rounded decimal hours.
    expect(res.json.totals.entryCount).toBe(2);
    expect(res.json.totals.seconds).toBe(6000);
    expect(res.json.totals.hmm).toBe("1:40");
    const preview = await t.app.request(
      "https://books.example.com/api/resources/timeEntries/all/actions/generate_invoice",
      {
        method: "POST",
        headers: {
          "CF-Connecting-IP": nextIp(),
          "Content-Type": "application/json",
          Cookie: ownerCookie,
        },
        body: JSON.stringify({
          clientSourceId: "c-acme",
          preview: true,
          format: "detailed",
          skipUnrated: true,
        }),
      },
    );
    const previewJson = (await preview.json()) as { preview?: { total?: number } };
    expect(res.json.totals.invoicePreviewTotal).toBe(previewJson.preview?.total);
    expect(res.json.totals.invoiceFooter).toContain("1hr40min");
    expect(res.json.totals.invoiceFooter).toContain("Website");
  });

  it("does not present a partial analysis as complete", async () => {
    const { post, ownerCookie } = await setup();
    let calls = 0;
    configureTimeReviewModel({
      async completeJson() {
        calls += 1;
        if (calls > 1) throw new Error("provider down");
        return { wording: [], other: [] };
      },
    });
    const res = await post(ownerCookie, { clientSourceId: "c-acme" });
    expect(res.status).toBe(502);
    expect(res.json.complete).not.toBe(true);
    expect(String(res.json.error)).toMatch(/provider down|review/i);
  });

  it("refuses a client the member cannot see, and a role without Time Tracking", async () => {
    const { t, post, ownerCookie } = await setup();
    configureTimeReviewModel({
      async completeJson() {
        return { wording: [], other: [], duplicates: [], consolidations: [] };
      },
    });

    const limited = createTeamMemberRecord(
      t.db,
      {
        email: "sam@example.com",
        firstName: "Sam",
        role: "employee",
        clientAccess: { mode: "specific", clientIds: ["c-globex"] },
      },
      { status: "Active" },
    );
    const limitedCookie = t.sessionCookie(limited.userSourceId);
    const hidden = await post(limitedCookie, { clientSourceId: "c-acme" });
    expect(hidden.status).toBe(404);

    const books = createTeamMemberRecord(
      t.db,
      { email: "pat@example.com", firstName: "Pat", role: "accountant" },
      { status: "Active" },
    );
    const booksCookie = t.sessionCookie(books.userSourceId);
    const denied = await post(booksCookie, { clientSourceId: "c-acme" });
    expect(denied.status).toBe(403);

    const missing = await post(ownerCookie, { clientSourceId: "c-missing" });
    expect(missing.status).toBe(404);
  });

  it("returns an empty complete report when the client has no unbilled time", async () => {
    const { t, post, ownerCookie } = await setup();
    t.db.delete(schema.timeEntries).run();
    let called = false;
    configureTimeReviewModel({
      async completeJson() {
        called = true;
        return {};
      },
    });
    const res = await post(ownerCookie, { clientSourceId: "c-acme" });
    expect(res.status).toBe(200);
    expect(res.json.complete).toBe(true);
    expect(res.json.totals.entryCount).toBe(0);
    expect(called).toBe(false);
  });
});
