import { z } from "zod";
import type { CatalogModel, Log, Provider } from "./types.ts";

/** Reserved for a model whose list names no smaller ceiling: some lists run to 943,718, and one such call would hold a whole limit's room. */
export const MAX_OUTPUT = 131_072;
/** Bounded output never goes under this, whatever the room. */
export const MIN_OUTPUT = 1024;
/** Before any list loads, a call is priced at this (USD per million tokens) and the full ceiling: dear enough never to under-reserve. */
export const COLD_PRICE: CatalogModel = { id: "", in: 30, cachedIn: 30, out: 150, output: MAX_OUTPUT };

const perM = (v: unknown) => {
  const n = Number(v);
  // A router's -1 and a missing field aren't prices.
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= 0 ? n * 1e6 : undefined;
};
const Tier = z.record(z.string(), z.unknown());
const Entry = z.looseObject({
  id: z.string(),
  name: z.unknown().optional(),
  created: z.unknown().optional(),
  supported_parameters: z.unknown().optional(),
  context_length: z.unknown().optional(),
  pricing: z.looseObject({ overrides: z.array(Tier).optional() }).optional(),
  top_provider: z.looseObject({ max_completion_tokens: z.unknown().optional() }).nullish(),
  architecture: z.looseObject({ input_modalities: z.unknown().optional(), output_modalities: z.unknown().optional() }).nullish(),
});
export const OpenRouterModels = z.looseObject({ data: z.array(z.unknown()) });

/** One OpenRouter `/models` entry as a catalog row, priced at its dearest tier (a long prompt's override, a cache write as input). */
export function openRouterModel(raw: unknown): CatalogModel | undefined {
  const p = Entry.safeParse(raw);
  if (!p.success) return undefined;
  const e = p.data;
  // A `:batch` model answers only the batch endpoint.
  if (e.id.endsWith(":batch")) return undefined;
  const modes = (v: unknown) => (Array.isArray(v) ? v : ["text"]);
  if (!modes(e.architecture?.input_modalities).includes("text") || !modes(e.architecture?.output_modalities).includes("text")) return undefined;
  const base = e.pricing ?? {};
  const prompt = perM(base["prompt"]);
  const completion = perM(base["completion"]);
  if (prompt === undefined || completion === undefined) return undefined;
  const tiers = [base, ...(e.pricing?.overrides ?? [])];
  const most = (keys: string[]) => Math.max(0, ...tiers.flatMap((t) => keys.map((k) => perM(t[k]) ?? 0)));
  // An explicit cache-read price of 0 is a price, not a missing one.
  const reads = tiers.map((t) => perM(t["input_cache_read"])).filter((n): n is number => n !== undefined);
  const ceiling = Number(e.top_provider?.max_completion_tokens) || Number(e.context_length) || MAX_OUTPUT;
  const supports = Array.isArray(e.supported_parameters) ? e.supported_parameters : undefined;
  const context = Number(e.context_length);
  const created = Number(e.created);
  return {
    id: e.id,
    in: most(["prompt", "input_cache_write", "input_cache_write_1h"]),
    cachedIn: reads.length ? Math.max(...reads) : prompt,
    out: most(["completion"]),
    output: Math.min(MAX_OUTPUT, Math.max(1, Math.floor(ceiling))),
    ...(typeof e.name === "string" && e.name ? { name: e.name } : {}),
    ...(Number.isFinite(context) && context > 0 ? { context } : {}),
    ...(Number.isFinite(created) && created > 0 && created < 8.64e12 / 1000 ? { created } : {}),
    ...(supports ? { tools: supports.includes("tools"), reasoning: supports.includes("reasoning") } : {}),
  };
}

export type PriceCache = {
  refresh(): Promise<void>;
  /** In-memory only: `cold` before the first load (which it starts in the background), `unlisted` for an id a loaded list lacks. */
  lookup(id: string): CatalogModel | "cold" | "unlisted";
  /** The loaded list (a refresh starts when none is loaded yet). */
  list(): CatalogModel[] | "cold";
};

/** A provider's price list; a failed refresh keeps the last good list. The caller schedules refreshes. */
export function createPriceCache(p: Provider, log: Log): PriceCache {
  let list: Map<string, CatalogModel> | undefined;
  let key: string | undefined;
  let pending: Promise<void> | undefined;
  const refresh = () =>
    (pending ??= (async () => {
      try {
        const at = p.catalogKey?.();
        const rows = await p.prices();
        if (!rows.length) throw new Error("the models list was empty");
        if (p.catalogKey?.() !== at) throw new Error("the provider's login changed while its list loaded");
        list = new Map(rows.map((m) => [m.id, m]));
        key = at;
      } catch (e) {
        log("model prices refresh failed", { provider: p.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
      }
    })().finally(() => {
      pending = undefined;
    }));
  return {
    refresh,
    lookup(id) {
      if (list && key === p.catalogKey?.()) return list.get(id) ?? "unlisted";
      void refresh();
      return "cold";
    },
    list() {
      if (list && key === p.catalogKey?.()) return [...list.values()];
      void refresh();
      return "cold";
    },
  };
}
