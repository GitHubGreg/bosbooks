/**
 * AI review of a client's unbilled time: wording, possible duplicate billing, consolidations
 * and other issues. Hours and money are never taken from the model.
 *
 * Uses the provider from Settings → AI. Decision-only providers cannot write a report.
 * Requests stay on the server; the browser never sees the API key.
 */
import { chat } from "@tanstack/ai";
import { z } from "zod";
import type { DatabaseClient } from "../../db/client";
import { readSettings } from "../settings-store";
import {
  emptyAiFindings,
  mergeAiFindings,
  sanitizeAiFindings,
} from "../../shared/time-entry-review";
import type { TimeReviewAiFindings } from "../../shared/time-entry-review";
import {
  AI_PROVIDERS,
  deciderConfigProblem,
  getAiBinding,
  isAiProviderId,
  isWorkersAiLocalError,
  WORKERS_AI_LOCAL_MESSAGE,
} from "./decider";
import type { AiProviderId } from "./decider";
import { parseJsonReply } from "./receipt-scan";

export const TIME_REVIEW_MODELS: Record<AiProviderId, string | null> = {
  cloudflare: "@cf/meta/llama-4-scout-17b-16e-instruct",
  typesafe: null,
  openai: "gpt-5.4-mini",
  gemini: "gemini-3.5-flash",
  openrouter: "openai/gpt-5.4-mini",
};

export const WORDING_BATCH_SIZE = 20;
export const DUPLICATE_BATCH_SIZE = 40;
const NOTE_CHARS = 3500;
const MAX_TOKENS = 8000;

export type TimeReviewConfig = { provider: AiProviderId; model: string; apiKey: string | null };

export type TimeReviewPromptEntry = {
  id: string;
  date: string;
  project: string;
  service: string;
  durationSeconds: number;
  durationHmm: string;
  note: string;
  billed: boolean;
  startedAt: string | null;
  member: string;
};

export type TimeReviewModel = {
  completeJson(prompt: string): Promise<unknown>;
};

let testModel: TimeReviewModel | null = null;

/** Tests inject a fake model so the review never calls a provider. */
export function configureTimeReviewModel(model: TimeReviewModel | null): void {
  testModel = model;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveTimeReviewConfig(db: DatabaseClient): {
  config: TimeReviewConfig | null;
  problem: string | null;
} {
  if (testModel)
    return {
      config: { provider: "cloudflare", model: TIME_REVIEW_MODELS.cloudflare!, apiKey: null },
      problem: null,
    };
  const settings = readSettings(db) as Record<string, unknown>;
  const ai = isRecord(settings.ai) ? settings.ai : {};
  const provider = str(ai.provider);
  if (!isAiProviderId(provider))
    return {
      config: null,
      problem: "AI is off. Choose a provider in Settings → AI to review unbilled time.",
    };
  const model = TIME_REVIEW_MODELS[provider];
  if (!model)
    return {
      config: null,
      problem: `${AI_PROVIDERS[provider].label} can't write a review. Choose another provider in Settings → AI.`,
    };
  const config: TimeReviewConfig = { provider, model, apiKey: str(ai.apiKey) || null };
  return { config, problem: deciderConfigProblem(config) };
}

const WORDING_INSTRUCTIONS = [
  "You review unbilled time entries before a client invoice is sent.",
  "Return JSON only, with keys wording and other.",
  "Flag wording that describes the work as an AI coding assistant would, or that exposes internal AI tools and session handling.",
  "Examples to flag: drafting a message for an assistant to send, taking screenshots for an AI tool, naming Cursor, Claude, ChatGPT or a local agent session, internal agent planning or delegation, and notes about creating or updating time entries.",
  "Do not flag ordinary client work: email to a client, a WhatsApp reply, a meeting, reviewing the client's email.",
  "Do not flag legitimate client work that builds AI features, integrates a model, or records an AI expense the client is paying.",
  "For each wording issue give entryId (the id from the list), problematicWording (exact text from the note) and suggestedReplacement (accurate replacement wording).",
  "In other, flag possible wrong project, inconsistent descriptions, time that looks far too large or small for the work, internal admin that may not belong on a client invoice, and anything else worth checking. Do not call these confirmed errors.",
  "Use only entry ids from the list. Never invent ids or URLs.",
  'Shape: {"wording":[{"entryId":"...","problematicWording":"...","suggestedReplacement":"..."}],"other":[{"entryIds":["..."],"issue":"...","evidence":"..."}]}',
].join("\n");

const DUPLICATE_INSTRUCTIONS = [
  "You compare time entries for possible duplicate billing.",
  "Return JSON only, with keys duplicates and consolidations.",
  "Compare every listed entry with every other, including different projects and dates.",
  "Look for identical or nearly identical descriptions, the same bug, feature, email or message logged twice, work logged in both a general entry and a specific one, repeated research, and work already covered by another entry.",
  "Entries marked billed are from a recent invoice: flag unbilled work that looks carried forward from them.",
  "Do not flag entries merely because they share a feature or project. Separate testing, debugging, deployment, implementation, follow-up and correspondence can be legitimate.",
  "assessment is likely or verify.",
  "When two or more unbilled entries should be merged, propose a consolidation: keepId, deleteIds, proposedDescription.",
  "Consolidation is a merge, not a summary. Keep all distinct work and as much original wording as possible, including technical details, figures, names, branch names, test results and deployment notes. Remove only clearly repeated sentences. Do not shorten for readability. Do not change durations.",
  "Correct internal AI wording in the merged text when needed, without changing the facts.",
  "Use only entry ids from the list. Never invent ids or URLs. Do not put billed entries in keepId or deleteIds.",
  'Shape: {"duplicates":[{"entryIds":["..."],"duplicatedContent":"...","explanation":"...","assessment":"likely"}],"consolidations":[{"keepId":"...","deleteIds":["..."],"proposedDescription":"..."}]}',
].join("\n");

function clipNote(note: string): string {
  const text = note.trim();
  return text.length <= NOTE_CHARS
    ? text
    : `${text.slice(0, NOTE_CHARS)}\n[note truncated for review]`;
}

function formatEntries(entries: TimeReviewPromptEntry[]): string {
  return entries
    .map((e) =>
      [
        `id: ${e.id}`,
        `date: ${e.date}`,
        `project: ${e.project}`,
        `service: ${e.service}`,
        `duration: ${e.durationHmm} (${e.durationSeconds} seconds)`,
        `billed: ${e.billed ? "yes" : "no"}`,
        e.startedAt ? `startedAt: ${e.startedAt}` : null,
        `member: ${e.member}`,
        `note:\n${clipNote(e.note) || "(empty)"}`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n---\n\n");
}

function compactEntries(entries: TimeReviewPromptEntry[]): string {
  return entries
    .map(
      (e) =>
        `${e.id} | ${e.date} | ${e.project} | ${e.durationHmm} | billed=${e.billed ? "yes" : "no"} | ${clipNote(e.note).replaceAll("\n", " / ") || "(empty)"}`,
    )
    .join("\n");
}

function chunk<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Overlapping windows so a pair split across a boundary is still compared. */
function overlappingChunks<T>(items: T[], size: number): T[][] {
  if (items.length <= size) return items.length ? [items] : [];
  const out: T[][] = [];
  const step = Math.max(1, Math.floor(size / 2));
  for (let i = 0; i < items.length; i += step) {
    out.push(items.slice(i, i + size));
    if (i + size >= items.length) break;
  }
  return out;
}

async function completeWithProvider(cfg: TimeReviewConfig, prompt: string): Promise<unknown> {
  if (testModel) return testModel.completeJson(prompt);
  if (cfg.provider === "cloudflare") {
    const binding = getAiBinding();
    if (!binding) throw new Error("This Worker has no AI binding.");
    const reply = await binding.run(cfg.model, {
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: MAX_TOKENS,
    });
    return parseJsonReply(reply);
  }
  const outputSchema = z.record(z.string(), z.unknown());
  const common = {
    threadId: crypto.randomUUID(),
    messages: [{ role: "user" as const, content: [{ type: "text" as const, content: prompt }] }],
    outputSchema,
  };
  const key = cfg.apiKey ?? "";
  switch (cfg.provider) {
    case "openai": {
      const { createOpenaiChat } = await import("@tanstack/ai-openai");
      return chat({
        ...common,
        adapter: createOpenaiChat(cfg.model as Parameters<typeof createOpenaiChat>[0], key),
        modelOptions: { max_output_tokens: MAX_TOKENS },
      });
    }
    case "gemini": {
      const { createGeminiChat } = await import("@tanstack/ai-gemini");
      return chat({
        ...common,
        adapter: createGeminiChat(cfg.model as Parameters<typeof createGeminiChat>[0], key),
        modelOptions: { maxOutputTokens: MAX_TOKENS },
      });
    }
    case "openrouter": {
      const { createOpenRouterText } = await import("@tanstack/ai-openrouter");
      return chat({
        ...common,
        adapter: createOpenRouterText(cfg.model as Parameters<typeof createOpenRouterText>[0], key),
        modelOptions: { maxCompletionTokens: MAX_TOKENS },
      });
    }
    default:
      throw new Error(`${AI_PROVIDERS[cfg.provider].label} can't write a review.`);
  }
}

async function ask(
  cfg: TimeReviewConfig,
  prompt: string,
  knownIds: string[],
): Promise<TimeReviewAiFindings> {
  let raw: unknown;
  try {
    raw = await completeWithProvider(cfg, prompt);
  } catch (err) {
    if (isWorkersAiLocalError(err)) throw new Error(WORKERS_AI_LOCAL_MESSAGE);
    throw err;
  }
  if (raw == null) throw new Error("The review model did not return a complete answer.");
  return sanitizeAiFindings(raw, knownIds);
}

/**
 * Reviews every unbilled entry. Throws if any batch fails, so a partial review is never returned.
 */
export async function analyzeUnbilledTime(
  cfg: TimeReviewConfig,
  unbilled: TimeReviewPromptEntry[],
  recentlyBilled: TimeReviewPromptEntry[],
): Promise<TimeReviewAiFindings> {
  if (unbilled.length === 0) return emptyAiFindings();
  const knownIds = [...unbilled, ...recentlyBilled].map((e) => e.id);
  const parts: TimeReviewAiFindings[] = [];

  for (const batch of chunk(unbilled, WORDING_BATCH_SIZE)) {
    const prompt = `${WORDING_INSTRUCTIONS}\n\nEntries:\n\n${formatEntries(batch)}`;
    parts.push(await ask(cfg, prompt, knownIds));
  }

  const catalog = [...unbilled, ...recentlyBilled];
  for (const batch of overlappingChunks(catalog, DUPLICATE_BATCH_SIZE)) {
    const prompt = `${DUPLICATE_INSTRUCTIONS}\n\nEntries:\n${compactEntries(batch)}`;
    parts.push(await ask(cfg, prompt, knownIds));
  }

  // Cross-batch pass: compact list of every entry, so pairs that never shared a window still meet.
  if (catalog.length > DUPLICATE_BATCH_SIZE) {
    const prompt = `${DUPLICATE_INSTRUCTIONS}\n\nEntries:\n${compactEntries(catalog)}`;
    parts.push(await ask(cfg, prompt, knownIds));
  }

  return mergeAiFindings(parts);
}
