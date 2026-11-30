// LLM layer. Uses Groq (fast open-weight models — switch between them to prove
// memory is portable across models) when GROQ_API_KEY is set, otherwise falls
// back to a deterministic offline agent so the whole app runs with zero API keys.
import { generateText, generateObject } from "ai";
import { createGroq } from "@ai-sdk/groq";
import { z } from "zod";
import { EXTRACTION_INSTRUCTIONS } from "./prompt.js";
import { MEMORY_TYPES, type MemoryType } from "./types.js";

export type ChatMsg = { role: "user" | "assistant"; content: string };

export function llmEnabled(): boolean {
  return Boolean(process.env.GROQ_API_KEY);
}

function model(id?: string) {
  const groq = createGroq({ apiKey: process.env.GROQ_API_KEY! });
  return groq(id ?? process.env.ENGRAM_MODEL ?? "openai/gpt-oss-20b");
}

export async function generateReply(
  system: string,
  messages: ChatMsg[],
  modelId?: string,
): Promise<string> {
  if (!llmEnabled()) return offlineReply(system, messages);
  const { text } = await generateText({ model: model(modelId), system, messages });
  return text;
}

const factSchema = z.object({
  facts: z
    .array(
      z.object({
        type: z.enum(MEMORY_TYPES),
        text: z.string().describe("one self-contained fact, absolute dates, user's wording"),
      }),
    )
    .describe("durable memories worth reusing weeks later; empty if none"),
});

export async function extractFacts(
  userText: string,
  assistantText: string,
  modelId?: string,
): Promise<{ type: MemoryType; text: string }[]> {
  if (!llmEnabled()) return offlineExtract(userText);
  const today = new Date().toISOString().slice(0, 10);
  const { object } = await generateObject({
    model: model(modelId),
    schema: factSchema,
    prompt: `${EXTRACTION_INSTRUCTIONS}

Today's date: ${today}.

USER said:
"""${userText}"""

ASSISTANT replied:
"""${assistantText}"""

Extract the durable memories from this turn.`,
  });
  return object.facts;
}

// ── Offline fallback (no API key) ──────────────────────────────────────────

function offlineReply(system: string, messages: ChatMsg[]): string {
  const recalled = (system.match(/## Recalled memories[\s\S]*/) || [""])[0]
    .split("\n")
    .filter((l) => l.startsWith("- ") && !l.includes("(none"))
    .map((l) => l.replace(/^- /, ""));
  const last = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  if (recalled.length) {
    return `Here's what I remember relevant to that:\n${recalled
      .map((r) => `• ${r}`)
      .join("\n")}\n\n(Offline mode — set OPENROUTER_API_KEY for full answers. I'll still remember anything durable you tell me.)`;
  }
  return `Got it: "${last}". I don't have a memory that matches yet — tell me your decisions, configs, gotchas or people and I'll remember them. (Offline mode: set OPENROUTER_API_KEY for full answers.)`;
}

function offlineExtract(userText: string): { type: MemoryType; text: string }[] {
  const t = userText.trim();
  if (t.length < 4) return [];
  const lower = t.toLowerCase();
  // Explicit request to keep something (a plan, note, snippet) — store the full
  // content verbatim, minus the "remember/save/store this:" lead-in.
  const ask = lower.match(/\b(remember|save|store|keep|note)( this| that)?\b[:,-]?\s*/);
  if (ask) {
    const body = t.slice((ask.index ?? 0) + ask[0].length).trim() || t;
    return [{ type: "plan", text: body }];
  }
  if (t.endsWith("?")) return [];
  let type: MemoryType | null = null;
  if (/\b(decid|chose|moved|switch|migrat|because|instead of)\b/.test(lower)) type = "decision";
  else if (/\b(env|url|key lives|set in|config|port|token|variable|\.env|dashboard)\b/.test(lower))
    type = "config";
  else if (/\b(bug|error|fails?|gotcha|workaround|fix|use .* instead|does ?n'?t work)\b/.test(lower))
    type = "gotcha";
  else if (/\b(leads|prefers|owns|is in|timezone|handles|works on|met )\b/.test(lower)) type = "person";
  else if (/\b(i prefer|i want|i like|always|never|my goal|i need)\b/.test(lower)) type = "preference";
  return type ? [{ type, text: t }] : [];
}

const expansions = new Map<string, string[]>();
// Small and fast on Groq. Override with ENGRAM_EXPAND_MODEL.
const EXPAND_MODEL = "openai/gpt-oss-20b";

/**
 * Related search words for a query, so recall finds memories phrased differently
 * ("payment provider" → payments, paystack, stripe…). Best-effort: returns [] on any problem.
 */
export async function expandQueryTerms(query: string): Promise<string[]> {
  const key = query.trim().toLowerCase().slice(0, 200);
  if (!key || !llmEnabled()) return [];
  const cached = expansions.get(key);
  if (cached) return cached;
  const id = process.env.ENGRAM_EXPAND_MODEL ?? EXPAND_MODEL;
  try {
    const { text } = await generateText({
      model: model(id),
      // Reasoning models answer much faster when asked to think only briefly.
      ...(id.includes("gpt-oss") ? { providerOptions: { groq: { reasoningEffort: "low" } } } : {}),
      system:
        "You expand search queries for someone's personal work notes. Reply with 6 to 12 lowercase single words a matching " +
        "note might contain: synonyms, specific product names, and common short forms (for example db for database). " +
        "Comma-separated, nothing else.",
      prompt: key,
      abortSignal: AbortSignal.timeout(4000),
    });
    const words = Array.from(new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1))).slice(0, 14);
    if (expansions.size > 500) expansions.clear();
    expansions.set(key, words);
    return words;
  } catch (err: any) {
    // Search still works without it, but say why in the logs: a removed model once failed silently.
    console.warn(`[llm] related-word expansion failed (${id}):`, err?.message || err);
    return [];
  }
}
