/**
 * Unbilled time review: deep links, hour totals and the invoice footer.
 * Hours and money are computed here from stored seconds and invoice preview amounts,
 * never from the model's arithmetic.
 */

export type TimeReviewEntryRef = {
  sourceId: string;
  date: string;
  projectName: string;
  durationSeconds: number;
  durationHmm: string;
  durationDecimalHours: string;
  openingLine: string;
  billed: boolean;
};

export type TimeReviewWording = {
  entry: TimeReviewEntryRef;
  problematicWording: string;
  suggestedReplacement: string;
};

export type TimeReviewDuplicate = {
  entries: TimeReviewEntryRef[];
  duplicatedContent: string;
  explanation: string;
  assessment: "likely" | "verify";
};

export type TimeReviewConsolidation = {
  keep: TimeReviewEntryRef;
  remove: TimeReviewEntryRef[];
  combinedSeconds: number;
  combinedHmm: string;
  combinedDecimalHours: string;
  proposedDescription: string;
};

export type TimeReviewOtherIssue = {
  entries: TimeReviewEntryRef[];
  issue: string;
  evidence: string;
};

export type TimeReviewProjectTotal = {
  projectSourceId: string | null;
  projectName: string;
  entryCount: number;
  seconds: number;
  hmm: string;
  amount: number;
  currencyCode: string;
};

export type TimeReviewCurrencyTotal = {
  currencyCode: string;
  amount: number;
};

export type TimeReviewTotals = {
  entryCount: number;
  seconds: number;
  hmm: string;
  hrMin: string;
  projects: TimeReviewProjectTotal[];
  amountsByCurrency: TimeReviewCurrencyTotal[];
  invoiceFooter: string;
  unratedCount: number;
  invoicePreviewTotal: number | null;
  invoicePreviewCurrency: string | null;
};

export type TimeReviewReport = {
  complete: true;
  clientSourceId: string;
  clientName: string;
  wording: TimeReviewWording[];
  duplicates: TimeReviewDuplicate[];
  consolidations: TimeReviewConsolidation[];
  other: TimeReviewOtherIssue[];
  totals: TimeReviewTotals;
};

export type TimeReviewAiWording = {
  entryId: string;
  problematicWording: string;
  suggestedReplacement: string;
};

export type TimeReviewAiDuplicate = {
  entryIds: string[];
  duplicatedContent: string;
  explanation: string;
  assessment: "likely" | "verify";
};

export type TimeReviewAiConsolidation = {
  keepId: string;
  deleteIds: string[];
  proposedDescription: string;
};

export type TimeReviewAiOther = {
  entryIds: string[];
  issue: string;
  evidence: string;
};

export type TimeReviewAiFindings = {
  wording: TimeReviewAiWording[];
  duplicates: TimeReviewAiDuplicate[];
  consolidations: TimeReviewAiConsolidation[];
  other: TimeReviewAiOther[];
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A search value that may still be wrapped in JSON quotes by the router. */
export function searchParamText(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  let v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).trim();
  return v || undefined;
}

export function parseTimeEntryDeepLink(search: Record<string, unknown>): {
  date?: string;
  entry?: string;
} {
  const date = searchParamText(search.date);
  const entry = searchParamText(search.entry) ?? searchParamText(search.entryId);
  return {
    ...(date && ISO_DAY.test(date) ? { date } : {}),
    ...(entry && entry.length <= 100 ? { entry } : {}),
  };
}

/** Opens Time Tracking on the entry's day and expands that entry. */
export function timeEntryReviewHref(sourceId: string, date: string): string {
  const q = new URLSearchParams();
  if (ISO_DAY.test(date)) q.set("date", date);
  q.set("entry", sourceId);
  return `/time-tracking?${q.toString()}`;
}

export function openingLine(note: string): string {
  const line = note
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  return line || "(no description)";
}

/** Minutes from stored seconds, matching Time Tracking's displayed minutes. */
export function durationMinutes(seconds: number): number {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  return sec > 0 ? Math.max(1, Math.round(sec / 60)) : 0;
}

export function formatHmmFromSeconds(seconds: number): string {
  const minutes = durationMinutes(seconds);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Invoice-footer style: 47hr35min. */
export function formatHrMin(seconds: number): string {
  const minutes = durationMinutes(seconds);
  return `${Math.floor(minutes / 60)}hr${String(minutes % 60).padStart(2, "0")}min`;
}

export function decimalHoursFromSeconds(seconds: number): string {
  const hours = Math.max(0, Number(seconds) || 0) / 3600;
  return hours.toFixed(2);
}

export function invoiceFooterText(
  workerName: string,
  totalSeconds: number,
  projects: Array<{ projectName: string; seconds: number }>,
): string {
  const name = workerName.trim() || "This";
  const lines = projects
    .filter((p) => p.seconds > 0)
    .map((p) => `- ${formatHrMin(p.seconds)} for ${p.projectName}`);
  return [`${name}'s work (${formatHrMin(totalSeconds)}) was divided into:`, ...lines].join("\n");
}

export function emptyAiFindings(): TimeReviewAiFindings {
  return { wording: [], duplicates: [], consolidations: [], other: [] };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown, max = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function asIds(value: unknown, known: Set<string>): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const id = asText(item, 100);
    if (id && known.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Keep only findings that name real entries from this review. */
export function sanitizeAiFindings(raw: unknown, knownIds: Iterable<string>): TimeReviewAiFindings {
  const known = new Set(knownIds);
  const root = asRecord(raw) ?? {};
  const wording: TimeReviewAiWording[] = [];
  for (const item of Array.isArray(root.wording) ? root.wording : []) {
    const row = asRecord(item);
    if (!row) continue;
    const entryId = asText(row.entryId ?? row.entry_id, 100);
    const problematicWording = asText(row.problematicWording ?? row.problematic_wording);
    const suggestedReplacement = asText(row.suggestedReplacement ?? row.suggested_replacement);
    if (!known.has(entryId) || !problematicWording) continue;
    wording.push({ entryId, problematicWording, suggestedReplacement });
  }
  const duplicates: TimeReviewAiDuplicate[] = [];
  for (const item of Array.isArray(root.duplicates) ? root.duplicates : []) {
    const row = asRecord(item);
    if (!row) continue;
    const entryIds = asIds(row.entryIds ?? row.entry_ids, known);
    if (entryIds.length < 2) continue;
    const assessment = asText(row.assessment, 20) === "likely" ? "likely" : "verify";
    duplicates.push({
      entryIds,
      duplicatedContent: asText(row.duplicatedContent ?? row.duplicated_content),
      explanation: asText(row.explanation),
      assessment,
    });
  }
  const consolidations: TimeReviewAiConsolidation[] = [];
  for (const item of Array.isArray(root.consolidations) ? root.consolidations : []) {
    const row = asRecord(item);
    if (!row) continue;
    const keepId = asText(row.keepId ?? row.keep_id, 100);
    const deleteIds = asIds(row.deleteIds ?? row.delete_ids, known).filter((id) => id !== keepId);
    const proposedDescription = asText(row.proposedDescription ?? row.proposed_description, 20000);
    if (!known.has(keepId) || deleteIds.length === 0 || !proposedDescription) continue;
    consolidations.push({ keepId, deleteIds, proposedDescription });
  }
  const other: TimeReviewAiOther[] = [];
  for (const item of Array.isArray(root.other) ? root.other : []) {
    const row = asRecord(item);
    if (!row) continue;
    const issue = asText(row.issue);
    if (!issue) continue;
    other.push({
      entryIds: asIds(row.entryIds ?? row.entry_ids, known),
      issue,
      evidence: asText(row.evidence),
    });
  }
  return { wording, duplicates, consolidations, other };
}

export function mergeAiFindings(parts: TimeReviewAiFindings[]): TimeReviewAiFindings {
  const merged = emptyAiFindings();
  const wordingKeys = new Set<string>();
  const dupKeys = new Set<string>();
  const consKeys = new Set<string>();
  const otherKeys = new Set<string>();
  for (const part of parts) {
    for (const w of part.wording) {
      const key = `${w.entryId}\0${w.problematicWording}`;
      if (wordingKeys.has(key)) continue;
      wordingKeys.add(key);
      merged.wording.push(w);
    }
    for (const d of part.duplicates) {
      const key = [...d.entryIds].sort().join("\0");
      if (dupKeys.has(key)) continue;
      dupKeys.add(key);
      merged.duplicates.push(d);
    }
    for (const c of part.consolidations) {
      const key = `${c.keepId}\0${[...c.deleteIds].sort().join(",")}`;
      if (consKeys.has(key)) continue;
      consKeys.add(key);
      merged.consolidations.push(c);
    }
    for (const o of part.other) {
      const key = `${o.issue}\0${[...o.entryIds].sort().join(",")}`;
      if (otherKeys.has(key)) continue;
      otherKeys.add(key);
      merged.other.push(o);
    }
  }
  return merged;
}

export function entryRef(input: {
  sourceId: string;
  date: string;
  projectName: string;
  durationSeconds: number;
  note: string;
  billed?: boolean;
}): TimeReviewEntryRef {
  return {
    sourceId: input.sourceId,
    date: input.date,
    projectName: input.projectName || "No project",
    durationSeconds: input.durationSeconds,
    durationHmm: formatHmmFromSeconds(input.durationSeconds),
    durationDecimalHours: decimalHoursFromSeconds(input.durationSeconds),
    openingLine: openingLine(input.note),
    billed: Boolean(input.billed),
  };
}

export function overlappingIntervalIssues(
  entries: Array<{
    sourceId: string;
    date: string;
    identitySourceId: string;
    startedAt: string | null;
    durationSeconds: number;
    projectName: string;
    note: string;
    billed?: boolean;
  }>,
): TimeReviewAiOther[] {
  const timed = entries
    .map((e) => {
      const start = Date.parse(e.startedAt ?? "");
      if (!Number.isFinite(start) || e.durationSeconds <= 0) return null;
      return { ...e, start, end: start + e.durationSeconds * 1000 };
    })
    .filter((e): e is NonNullable<typeof e> => e !== null);
  const issues: TimeReviewAiOther[] = [];
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      const a = timed[i]!;
      const b = timed[j]!;
      if (a.identitySourceId !== b.identitySourceId) continue;
      if (a.start < b.end && b.start < a.end) {
        issues.push({
          entryIds: [a.sourceId, b.sourceId],
          issue: "These entries have overlapping start and end times.",
          evidence: `${a.date} ${a.projectName} overlaps ${b.date} ${b.projectName}.`,
        });
      }
    }
  }
  return issues;
}
