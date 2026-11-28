// The model provider's shared words: the instance's one provider (data/kernel/provider.json), the roles a caller names
// instead of a model id (`role:default|checker|advisor|chat`), what one call used, and the normalised errors every adapter
// and the Responses reader (responses.ts) speak. Copied (scripts/sync-shared.ts) beside responses.ts wherever that goes.

/** What a failed model call means, whatever vendor said it. */
export type ErrorKind = "quota" | "auth" | "ineligible" | "unsupported" | "unavailable";
export const ERROR_KINDS: readonly ErrorKind[] = ["quota", "auth", "ineligible", "unsupported", "unavailable"];

export class ProviderError extends Error {
  kind: ErrorKind;
  status: number;
  resetAt?: string;
  param?: string;
  constructor(kind: ErrorKind, message: string, o: { status?: number; resetAt?: string; param?: string } = {}) {
    super(message);
    this.kind = kind;
    this.status = o.status ?? STATUS[kind];
    if (o.resetAt) this.resetAt = o.resetAt;
    if (o.param) this.param = o.param;
  }
}
/** The status the gateway answers a kind with. */
export const STATUS: Record<ErrorKind, number> = { quota: 429, auth: 403, ineligible: 403, unsupported: 400, unavailable: 503 };

/**
 * A vendor's error code (or the gateway's own `type`, which is the kind itself) → its kind; undefined for any other code.
 * The one table: adapters classify with it, the Responses reader types errors with it.
 */
export function errorKind(code: string): ErrorKind | undefined {
  if ((ERROR_KINDS as string[]).includes(code)) return code as ErrorKind;
  return VENDOR_CODES[code];
}
const VENDOR_CODES: Record<string, ErrorKind> = {
  subscription_sharing_usage_limit_exceeded: "quota",
  subscription_sharing_user_not_eligible: "ineligible",
  subscription_sharing_unsupported_capability: "unsupported",
  subscription_sharing_usage_unavailable: "unavailable",
  subscription_sharing_user_unavailable: "unavailable",
  subscription_sharing_invalid_user: "auth",
};

/** What one call used: tokens (input without the cached part), and what it cost when the vendor says. */
export type Usage = { input: number; cached: number; output: number; costUsd?: number; model: string };

export const ROLES = ["default", "checker", "advisor", "chat"] as const;
export type Role = (typeof ROLES)[number];
/** A model id a caller sends instead of a concrete one: the active provider's pick for that role. */
export const ROLE_ID = /^role:(default|checker|advisor|chat)$/;
export type Pick = { model: string; effort: string };
/** A provider's picks: default (agents, chat), checker (grader, reviewer), advisor; chat (the fast lane) is default's when absent. */
export type Picks = Record<"default" | "checker" | "advisor", Pick> & { chat?: Pick };
export type ProviderState = {
  provider: string;
  account?: string;
  picks: Record<string, Picks>;
  privacy_ack?: string;
  paused?: { kind: "quota" | "auth" | "switch"; until?: string; at: string };
};

/** Which engine conversation a resumable session belongs to: one from another provider, account or engine never resumes. */
export const sessionKey = (provider: string, account: string | undefined, engine: string): string => `${provider}:${account ?? ""}:${engine}`;

/** A model the provider lists: USD per million tokens (an estimate on a plan), `created` in unix seconds, `context` and `output` in tokens. */
export type CatalogModel = { id: string; name: string; provider: string; created: number; context: number; output: number; in: number; cached_in: number | null; out: number; tools: boolean; reasoning: boolean };
/** A model's prices for a reservation: USD per million tokens, and the output ceiling. */
export type Price = { in: number; cached_in: number; out: number; max_output: number };
export type PriceLookup = { prices: Price[] } | { missing: string[] } | { unavailable: true };
export type Route = "responses" | "chat/completions" | "messages" | "embeddings";
