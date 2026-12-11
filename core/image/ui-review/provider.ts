// The model provider's shared words: the instance's one provider (data/kernel/provider.json), roles a caller names instead of a model id (`role:default|checker|advisor|chat`), what a call used, and the normalised errors adapters and responses.ts speak. Copied (scripts/sync-shared.ts) beside responses.ts; imports nothing so every package's build takes it.

export type ErrorKind = "quota" | "auth" | "ineligible" | "unsupported" | "unavailable";

export const STATUS: Record<ErrorKind, number> = { quota: 429, auth: 403, ineligible: 403, unsupported: 400, unavailable: 503 };

export type Usage = { input: number; cached: number; output: number; costUsd?: number | undefined; model: string };

export const ROLES = ["default", "checker", "advisor", "chat"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_ID = /^role:(default|checker|advisor|chat)$/;
export type Pick = { model: string; effort: string };
/** A provider's picks: default (agents, chat), checker (grader, reviewer), advisor; chat (the fast lane) is default's when absent. */
export type Picks = Record<"default" | "checker" | "advisor", Pick> & { chat?: Pick | undefined };
export type ProviderState = {
  provider: string;
  account?: string | undefined;
  picks: Record<string, Picks>;
  privacy_ack?: string | undefined;
  /** When the model step finished: the provider was signed in and its probe passed. Latched: a quota stop or an expired sign-in never clears it. */
  ready?: string | undefined;
  /** A pause of `kind` that began `at`: `credential` is the login generation the failing attempt ran under, so a pause from a
   * superseded login is ignored and a late unpause from that login can't clear the current one. Absent: the switch pause, or one no
   * credential names, which clears as before. */
  paused?: { kind: "quota" | "auth" | "switch"; until?: string | undefined; at: string; credential?: string | undefined };
};

/** A model the provider lists: USD per million tokens (an estimate on a plan), `created` in unix seconds, `context` and `output` in tokens. */
export type CatalogModel = { id: string; name: string; provider: string; created: number; context: number; output: number; in: number; cached_in: number | null; out: number; tools: boolean; reasoning: boolean };
export type Route = "responses" | "chat/completions" | "messages" | "embeddings";
