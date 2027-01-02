/**
 * POST /api/time-entries/ai-review { clientSourceId }
 * Read-only review of a client's unbilled time. Does not edit, delete or invoice anything.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { clients, projects, services, timeEntries } from "../../db/schema";
import {
  entryRef,
  invoiceFooterText,
  overlappingIntervalIssues,
  formatHmmFromSeconds,
  formatHrMin,
} from "../../shared/time-entry-review";
import type { TimeReviewEntryRef, TimeReviewReport } from "../../shared/time-entry-review";
import { analyzeUnbilledTime, resolveTimeReviewConfig } from "../ai/time-review";
import type { TimeReviewPromptEntry } from "../ai/time-review";
import { isWorkersAiLocalError, WORKERS_AI_LOCAL_MESSAGE } from "../ai/decider";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { executeResourceAction } from "../repositories/resources";
import { entryDate } from "../repositories/retainer-usage";
import { rateLimit } from "../services/auth-store";
import { canSeeClient, clientFilterOf, scopeOf } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const TimeReviewInput = z.object({
  clientSourceId: z.string().trim().min(1).max(100),
});

export const TIME_REVIEW_RATE_LIMIT = 20;
const RECENT_BILLED_DAYS = 60;
const RECENT_BILLED_LIMIT = 80;

function asOpError(err: unknown): OpError {
  const message = err instanceof Error ? err.message : String(err);
  if (isWorkersAiLocalError(err)) return new OpError(400, WORKERS_AI_LOCAL_MESSAGE);
  return new OpError(
    /Settings → AI|no AI binding|can't write a review|local development/i.test(message) ? 400 : 502,
    message,
  );
}

function clientNameOf(row: {
  organization: string | null;
  firstName: string | null;
  lastName: string | null;
}): string {
  return (
    row.organization?.trim() ||
    [row.firstName, row.lastName].filter(Boolean).join(" ").trim() ||
    "Client"
  );
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isUnbilledBillable(row: typeof timeEntries.$inferSelect): boolean {
  return (
    !row.billed &&
    row.billable !== false &&
    !row.activeTimer &&
    Number(row.duration ?? 0) > 0 &&
    row.isLogged !== false
  );
}

type LoadedEntry = TimeReviewPromptEntry & {
  sourceId: string;
  projectSourceId: string | null;
  identitySourceId: string;
  durationSeconds: number;
  clientSourceId: string | null;
};

function loadClientEntries(
  ctx: OpContext,
  clientSourceId: string,
  today: string,
): { unbilled: LoadedEntry[]; recentlyBilled: LoadedEntry[]; clientName: string } {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) throw new OpError(404, "Client not found");
  const projectRows = ctx.db
    .select({
      sourceId: projects.sourceId,
      title: projects.title,
      clientSourceId: projects.clientSourceId,
    })
    .from(projects)
    .all();
  const projectById = new Map(projectRows.map((p) => [p.sourceId, p]));
  const serviceName = new Map(
    ctx.db
      .select({ sourceId: services.sourceId, title: services.name })
      .from(services)
      .all()
      .map((s) => [s.sourceId, s.title ?? s.sourceId]),
  );
  const scope = scopeOf(ctx);
  const ownOnly = scope.timeEntries !== "all";
  const billedAfter = addDays(today, -RECENT_BILLED_DAYS);

  const rows = ctx.db
    .select()
    .from(timeEntries)
    .where(and(eq(timeEntries.clientSourceId, clientSourceId)))
    .all();
  // Time stored only on the project (no client id) still belongs to this client.
  const projectOnly = ctx.db
    .select()
    .from(timeEntries)
    .all()
    .filter((row) => {
      if (row.clientSourceId) return false;
      const project = row.projectSourceId ? projectById.get(row.projectSourceId) : undefined;
      return project?.clientSourceId === clientSourceId;
    });

  const loaded: LoadedEntry[] = [];
  for (const row of [...rows, ...projectOnly]) {
    const project = row.projectSourceId ? projectById.get(row.projectSourceId) : undefined;
    const rowClient = row.clientSourceId ?? project?.clientSourceId ?? null;
    if (rowClient !== clientSourceId) continue;
    if (!canSeeClient(ctx, rowClient)) continue;
    if (ownOnly && !(row.identitySourceId && scope.ownerIds.has(row.identitySourceId))) continue;
    const date = entryDate(row);
    const durationSeconds = Number(row.duration ?? 0) || 0;
    loaded.push({
      id: row.sourceId,
      sourceId: row.sourceId,
      date,
      project: project?.title ?? (row.projectSourceId ? "Unknown project" : "No project"),
      projectSourceId: row.projectSourceId,
      service: row.serviceSourceId
        ? (serviceName.get(row.serviceSourceId) ?? "Unknown service")
        : "No service",
      durationSeconds,
      durationHmm: formatHmmFromSeconds(durationSeconds),
      note: row.note ?? "",
      billed: Boolean(row.billed),
      startedAt: row.startedAt,
      member: row.identitySourceId ?? "",
      identitySourceId: row.identitySourceId ?? "",
      clientSourceId: rowClient,
    });
  }

  const unbilled = loaded
    .filter((e) => {
      const row = [...rows, ...projectOnly].find((r) => r.sourceId === e.sourceId);
      return row ? isUnbilledBillable(row) : false;
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.sourceId.localeCompare(b.sourceId));

  const recentlyBilled = loaded
    .filter((e) => e.billed && e.date >= billedAfter && e.durationSeconds > 0)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, RECENT_BILLED_LIMIT);

  return { unbilled, recentlyBilled, clientName: clientNameOf(client) };
}

function refsOf(entries: LoadedEntry[]): Map<string, TimeReviewEntryRef> {
  return new Map(
    entries.map((e) => [
      e.sourceId,
      entryRef({
        sourceId: e.sourceId,
        date: e.date,
        projectName: e.project,
        durationSeconds: e.durationSeconds,
        note: e.note,
        billed: e.billed,
      }),
    ]),
  );
}

async function invoicePreview(
  ctx: OpContext,
  clientSourceId: string,
  unbilled: LoadedEntry[],
  today: string,
): Promise<{
  total: number | null;
  currencyCode: string | null;
  unratedCount: number;
  amountByProject: Map<string, number>;
  error: string | null;
}> {
  const empty = {
    total: null,
    currencyCode: null,
    unratedCount: 0,
    amountByProject: new Map<string, number>(),
    error: null,
  };
  if (unbilled.length === 0) return empty;
  const scope = scopeOf(ctx);
  const body =
    scope.timeEntries === "all"
      ? {
          clientSourceId,
          preview: true,
          format: "detailed",
          skipUnrated: true,
        }
      : {
          timeEntryIds: unbilled.map((e) => e.sourceId),
          preview: true,
          format: "detailed",
          skipUnrated: true,
        };
  const result = (await executeResourceAction(
    ctx.db,
    "timeEntries",
    "all",
    "generate_invoice",
    body,
    {
      canSeeClient: clientFilterOf(ctx),
    },
  )) as {
    ok?: boolean;
    error?: string;
    preview?: {
      total?: number;
      currencyCode?: string;
      unratedCount?: number;
      lines?: Array<{
        amount?: number;
        modernTimeEntries?: string[];
        projectSourceId?: string | null;
      }>;
    };
  };
  if (!result.ok || !result.preview) {
    const error = typeof result.error === "string" ? result.error : "Invoice preview failed";
    if (/^No unbilled time/.test(error)) return empty;
    return { ...empty, error };
  }
  const amountByProject = new Map<string, number>();
  const byId = new Map(unbilled.map((e) => [e.sourceId, e]));
  for (const line of result.preview.lines ?? []) {
    const amount = Number(line.amount ?? 0) || 0;
    const ids = Array.isArray(line.modernTimeEntries) ? line.modernTimeEntries : [];
    const projectId =
      (typeof line.projectSourceId === "string" && line.projectSourceId) ||
      (ids[0] ? (byId.get(ids[0])?.projectSourceId ?? "") : "");
    amountByProject.set(projectId, (amountByProject.get(projectId) ?? 0) + amount);
  }
  return {
    total: Number(result.preview.total ?? 0) || 0,
    currencyCode: result.preview.currencyCode ?? null,
    unratedCount: Number(result.preview.unratedCount ?? 0) || 0,
    amountByProject,
    error: null,
  };
}

function buildTotals(
  ctx: OpContext,
  unbilled: LoadedEntry[],
  preview: Awaited<ReturnType<typeof invoicePreview>>,
): TimeReviewReport["totals"] {
  const seconds = unbilled.reduce((sum, e) => sum + e.durationSeconds, 0);
  const byProject = new Map<
    string,
    { projectSourceId: string | null; projectName: string; seconds: number; entryCount: number }
  >();
  for (const e of unbilled) {
    const key = e.projectSourceId ?? "";
    const cur = byProject.get(key) ?? {
      projectSourceId: e.projectSourceId,
      projectName: e.project,
      seconds: 0,
      entryCount: 0,
    };
    cur.seconds += e.durationSeconds;
    cur.entryCount += 1;
    byProject.set(key, cur);
  }
  const currencyCode = preview.currencyCode ?? "USD";
  const projects = [...byProject.values()]
    .sort((a, b) => a.projectName.localeCompare(b.projectName))
    .map((p) => ({
      ...p,
      hmm: formatHmmFromSeconds(p.seconds),
      amount: preview.amountByProject.get(p.projectSourceId ?? "") ?? 0,
      currencyCode,
    }));
  const worker = ctx.session?.member.firstName || ctx.session?.member.fullName || "This";
  return {
    entryCount: unbilled.length,
    seconds,
    hmm: formatHmmFromSeconds(seconds),
    hrMin: formatHrMin(seconds),
    projects,
    amountsByCurrency: preview.total == null ? [] : [{ currencyCode, amount: preview.total }],
    invoiceFooter: invoiceFooterText(
      worker,
      seconds,
      projects.map((p) => ({ projectName: p.projectName, seconds: p.seconds })),
    ),
    unratedCount: preview.unratedCount,
    invoicePreviewTotal: preview.total,
    invoicePreviewCurrency: preview.currencyCode,
  };
}

export const review = defineOp({
  access: "session",
  input: TimeReviewInput,
  run: async (ctx, input) => {
    if (!canSeeClient(ctx, input.clientSourceId)) throw new OpError(404, "Client not found");
    const who = ctx.session?.userSourceId ?? "anonymous";
    if (!rateLimit(ctx.sqlite, `time-review:${who}`, TIME_REVIEW_RATE_LIMIT, 60 * 60 * 1000))
      throw new OpError(429, "Too many time reviews. Wait a bit and try again.");

    const today = businessToday(loadReportBusinessInfo(ctx.db));
    const { unbilled, recentlyBilled, clientName } = loadClientEntries(
      ctx,
      input.clientSourceId,
      today,
    );
    const preview = await invoicePreview(ctx, input.clientSourceId, unbilled, today);
    const totals = buildTotals(ctx, unbilled, preview);
    const known = refsOf([...unbilled, ...recentlyBilled]);

    const programmaticOther = overlappingIntervalIssues(
      unbilled.map((e) => ({
        sourceId: e.sourceId,
        date: e.date,
        identitySourceId: e.identitySourceId,
        startedAt: e.startedAt,
        durationSeconds: e.durationSeconds,
        projectName: e.project,
        note: e.note,
      })),
    );
    if (preview.unratedCount > 0) {
      programmaticOther.push({
        entryIds: [],
        issue: `${preview.unratedCount} unbilled ${preview.unratedCount === 1 ? "entry has" : "entries have"} no hourly rate, so ${preview.unratedCount === 1 ? "it is" : "they are"} left out of the billable total.`,
        evidence: "Invoice preview skipped time with no rate.",
      });
    }
    if (preview.error) {
      programmaticOther.push({
        entryIds: [],
        issue: "The invoice preview could not confirm the billable total.",
        evidence: preview.error,
      });
    }
    for (const e of unbilled) {
      if (!e.projectSourceId) {
        programmaticOther.push({
          entryIds: [e.sourceId],
          issue: "This entry has no project.",
          evidence: e.note.slice(0, 200) || "(no description)",
        });
      }
      if (e.durationSeconds >= 12 * 3600) {
        programmaticOther.push({
          entryIds: [e.sourceId],
          issue: "This entry is 12 hours or longer.",
          evidence: `${e.durationHmm} on ${e.date}.`,
        });
      }
    }

    if (unbilled.length === 0) {
      const report: TimeReviewReport = {
        complete: true,
        clientSourceId: input.clientSourceId,
        clientName,
        wording: [],
        duplicates: [],
        consolidations: [],
        other: [],
        totals,
      };
      return report;
    }

    const { config, problem } = resolveTimeReviewConfig(ctx.db);
    if (!config || problem) throw new OpError(400, problem ?? "AI is off.");

    let findings;
    try {
      findings = await analyzeUnbilledTime(config, unbilled, recentlyBilled);
    } catch (err) {
      throw asOpError(err);
    }

    const report: TimeReviewReport = {
      complete: true,
      clientSourceId: input.clientSourceId,
      clientName,
      wording: findings.wording.flatMap((w) => {
        const entry = known.get(w.entryId);
        return entry && !entry.billed
          ? [
              {
                entry,
                problematicWording: w.problematicWording,
                suggestedReplacement: w.suggestedReplacement,
              },
            ]
          : [];
      }),
      duplicates: findings.duplicates.flatMap((d) => {
        const entries = d.entryIds
          .map((id) => known.get(id))
          .filter((e): e is TimeReviewEntryRef => Boolean(e));
        return entries.length >= 2
          ? [
              {
                entries,
                duplicatedContent: d.duplicatedContent,
                explanation: d.explanation,
                assessment: d.assessment,
              },
            ]
          : [];
      }),
      consolidations: findings.consolidations.flatMap((c) => {
        const keep = known.get(c.keepId);
        const remove = c.deleteIds
          .map((id) => known.get(id))
          .filter((e): e is TimeReviewEntryRef => e != null && !e.billed);
        if (!keep || keep.billed || remove.length === 0) return [];
        const combinedSeconds =
          keep.durationSeconds + remove.reduce((s, e) => s + e.durationSeconds, 0);
        return [
          {
            keep,
            remove,
            combinedSeconds,
            combinedHmm: formatHmmFromSeconds(combinedSeconds),
            combinedDecimalHours: (combinedSeconds / 3600).toFixed(2),
            proposedDescription: c.proposedDescription,
          },
        ];
      }),
      other: [...programmaticOther, ...findings.other].flatMap((o) => {
        const entries = o.entryIds
          .map((id) => known.get(id))
          .filter((e): e is TimeReviewEntryRef => Boolean(e));
        return [{ entries, issue: o.issue, evidence: o.evidence }];
      }),
      totals,
    };
    return report;
  },
});
