import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PROMPT_IDS = ["rules", "loop", "chat", "reviewer", "advisor", "fanout", "deferred"] as const;
export type PromptId = (typeof PROMPT_IDS)[number];
export type Prompts = Record<PromptId, { text: string; rev: string }>;

export const PROMPTS_DIR = join(import.meta.dirname, "../../prompts");

const entry = (dir: string, id: PromptId) => {
  const path = join(dir, `${id}.md`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(`prompt file missing: ${path}`, { cause });
  }
  return { text, rev: createHash("sha256").update(text).digest("hex").slice(0, 12) };
};

/** Reads every prompt once, synchronously; `rev` keys recorded model output to the exact prompt text. */
export function loadPrompts(dir: string): Prompts {
  return {
    rules: entry(dir, "rules"),
    loop: entry(dir, "loop"),
    chat: entry(dir, "chat"),
    reviewer: entry(dir, "reviewer"),
    advisor: entry(dir, "advisor"),
    fanout: entry(dir, "fanout"),
    deferred: entry(dir, "deferred"),
  };
}
