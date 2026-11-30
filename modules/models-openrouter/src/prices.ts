// Prices from OpenRouter's public models list: the gateway reserves each call at these before it is sent (adapter.ts price); what a call is
// recorded at is OpenRouter's own per-call cost (usage.cost). Refreshed hourly; a failed refresh keeps the last good list. A model the list
// doesn't name is looked up again at most once a minute, so a new model works without waiting for the hour. The same list feeds the board's model picker.

import type { CatalogModel, Price, PriceLookup } from "../../../kernel/sdk/src/provider.ts";
export type { CatalogModel, Price };

// Reserved for and sent when a call names no limit (Codex names none): the list's own ceiling runs to 943718 for some models, and one such call would hold a whole cap's room.
export const MAX_OUTPUT = 131072;
const REFRESH_MS = 3600_000;
const MISS_MS = 60_000;

type Pricing = Record<string, unknown> & { overrides?: Record<string, unknown>[] };
type Entry = { id?: unknown; name?: unknown; created?: unknown; context_length?: unknown; pricing?: Pricing; top_provider?: { max_completion_tokens?: unknown } | null; architecture?: { input_modalities?: unknown; output_modalities?: unknown } | null; supported_parameters?: unknown };


export function catalogOf(e: Entry): CatalogModel | undefined {
  // A `:batch` model answers only the batch endpoint, which no interactive route (chat, messages, responses) reaches.
  if (typeof e.id !== "string" || e.id.endsWith(":batch")) return undefined;
  const modes = (v: unknown) => (Array.isArray(v) ? v : ["text"]);
  if (!modes(e.architecture?.input_modalities).includes("text") || !modes(e.architecture?.output_modalities).includes("text")) return undefined;
  const inn = perM(e.pricing?.prompt), out = perM(e.pricing?.completion);
  if (inn === undefined || out === undefined) return undefined;
  const params = Array.isArray(e.supported_parameters) ? e.supported_parameters : [];
  return { id: e.id, name: typeof e.name === "string" && e.name ? e.name : e.id, provider: e.id.replace(/^~/, "").split("/")[0]!, created: Number(e.created) || 0, context: Number(e.context_length) || 0, output: Number(e.top_provider?.max_completion_tokens) || Number(e.context_length) || 0, in: inn, cached_in: perM(e.pricing?.input_cache_read) ?? null, out, tools: params.includes("tools"), reasoning: params.includes("reasoning") };
}

// A router's -1 and a missing field aren't prices.
const perM = (v: unknown) => { const n = Number(v); return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= 0 ? n * 1e6 : undefined; };

export function priceOf(e: Entry): Price | undefined {
  const tiers = [e.pricing ?? {}, ...(Array.isArray(e.pricing?.overrides) ? e.pricing.overrides : [])];
  const prompt = perM(e.pricing?.prompt), completion = perM(e.pricing?.completion);
  if (prompt === undefined || completion === undefined) return undefined;
  // Dearest tier: a long prompt's override, and a cache write (billed above plain input) priced as input.
  const most = (keys: string[]) => Math.max(0, ...tiers.flatMap((t) => keys.map((k) => perM(t[k]) ?? 0)));
  const ceiling = Number(e.top_provider?.max_completion_tokens) || Number(e.context_length) || MAX_OUTPUT;
  // An explicit cache-read price of 0 is a price (some free cached reads), not a missing one: only an absent value falls back to the prompt price.
  const cacheRead = tiers.flatMap((t) => ["input_cache_read"].map((k) => perM(t[k]))).filter((n): n is number => n !== undefined);
  return {
    in: most(["prompt", "input_cache_write", "input_cache_write_1h"]),
    cached_in: cacheRead.length ? Math.max(...cacheRead) : prompt,
    out: most(["completion"]),
    max_output: Math.min(MAX_OUTPUT, Math.max(1, Math.floor(ceiling))),
  };
}

export function createPrices({ url, now = Date.now, retryMs = [1000, 3000], log = () => {} }: { url: string; now?: () => number; retryMs?: number[]; log?: (msg: string, f?: Record<string, unknown>) => void }) {
  let list = new Map<string, Price>();
  let catalog: CatalogModel[] = [];
  let tried = 0;
  let pending: Promise<void> | undefined;
  // One fetch shared by every waiting caller; the last good list stays on any failure.
  const refresh = () => (pending ??= (async () => {
    tried = now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`OpenRouter's models list answered ${res.status}`);
      const data = ((await res.json()) as { data?: Entry[] }).data;
      const next = new Map<string, Price>();
      const rows: CatalogModel[] = [];
      for (const e of Array.isArray(data) ? data : []) {
        const p = typeof e?.id === "string" ? priceOf(e) : undefined;
        if (p) next.set(e.id as string, p);
        const row = e && catalogOf(e);
        if (row) rows.push(row);
      }
      if (!next.size) throw new Error("OpenRouter's models list was empty");
      list = next;
      catalog = rows;
    } catch (e) {
      log("model prices refresh failed", { err: String((e as Error).message).slice(0, 200) });
    }
  })().finally(() => (pending = undefined)));
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  timer.unref();
  return {
    refresh,
    async lookup(ids: string[]): Promise<PriceLookup> {
      const absent = () => ids.filter((id) => !list.has(id));
      if (absent().length && (!list.size || now() - tried >= MISS_MS)) await refresh();
      for (let n = 0; !list.size && n < retryMs.length; n++) { await new Promise((r) => setTimeout(r, retryMs[n])); await refresh(); }
      if (!list.size) return { unavailable: true };
      const missing = absent();
      return missing.length ? { missing } : { prices: ids.map((id) => list.get(id)!) };
    },
    async catalog(): Promise<CatalogModel[]> {
      if (!catalog.length && (pending || now() - tried >= MISS_MS)) await refresh(); // a read already under way is waited for
      return catalog;
    },
    close: () => clearInterval(timer),
  };
}
