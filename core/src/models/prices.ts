import { z } from "zod";
import type { CatalogModel, Log, Provider } from "./types.ts";

/** Reserved for a model whose list names no smaller ceiling: some lists run to 943,718, and one such call would hold a whole limit's room. */
export const MAX_OUTPUT = 131_072;
/** Bounded output never goes under this, whatever the room. */
export const MIN_OUTPUT = 1024;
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
  reasoning: z.unknown().optional(),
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
  const reasoning = z.looseObject({ mandatory: z.unknown().optional(), supported_efforts: z.unknown().optional() }).safeParse(e.reasoning);
  const efforts = reasoning.success && Array.isArray(reasoning.data.supported_efforts) ? reasoning.data.supported_efforts.filter((v): v is string => typeof v === "string") : undefined;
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
    ...(reasoning.success && reasoning.data.mandatory === true ? { reasoningMandatory: true } : {}),
    ...(efforts?.length ? { reasoningEfforts: efforts } : {}),
  };
}

const StoredModel = z.object({ id: z.string().min(1), in: z.number().nonnegative(), cachedIn: z.number().nonnegative(), out: z.number().nonnegative(), output: z.number().positive(), name: z.string().optional(), context: z.number().optional(), created: z.number().optional(), tools: z.boolean().optional(), reasoning: z.boolean().optional(), reasoningMandatory: z.boolean().optional(), reasoningEfforts: z.array(z.string()).optional() });
const catalogModel = (m: z.infer<typeof StoredModel>): CatalogModel => ({
  id: m.id,
  in: m.in,
  cachedIn: m.cachedIn,
  out: m.out,
  output: m.output,
  ...(m.name !== undefined ? { name: m.name } : {}),
  ...(m.context !== undefined ? { context: m.context } : {}),
  ...(m.created !== undefined ? { created: m.created } : {}),
  ...(m.tools !== undefined ? { tools: m.tools } : {}),
  ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
  ...(m.reasoningMandatory !== undefined ? { reasoningMandatory: m.reasoningMandatory } : {}),
  ...(m.reasoningEfforts !== undefined ? { reasoningEfforts: m.reasoningEfforts } : {}),
});
const StoredCatalog = z.array(StoredModel).min(1);

/** Where the last good list of each provider and account lives, so a start has prices before its first refresh finishes. */
export type CatalogStore = {
  load(provider: string, account: string): Promise<unknown>;
  save(provider: string, account: string, models: CatalogModel[]): Promise<void>;
};

export type PriceCache = {
  refresh(): Promise<void>;
  /** Loads the persisted copy for the provider's current account into memory; a corrupt copy is said loudly and counts as none. */
  hydrate(): Promise<void>;
  /** In-memory only: `cold` when no list is loaded for the provider's current account (a refresh starts in the background), `unlisted` for an id a loaded list lacks. */
  lookup(id: string): CatalogModel | "cold" | "unlisted";
  /** The loaded list (a refresh starts when none is loaded yet). */
  list(): CatalogModel[] | "cold";
};

/** A provider's price list, scoped to its account; a failed refresh keeps the last good list, which is persisted. The caller schedules refreshes. */
export function createPriceCache(p: Provider, log: Log, store?: CatalogStore): PriceCache {
  let list: Map<string, CatalogModel> | undefined;
  let key: string | undefined;
  let pending: Promise<void> | undefined;
  const account = () => p.catalogKey?.() ?? "";
  const refresh = () =>
    (pending ??= (async () => {
      try {
        const at = p.catalogKey?.();
        const rows = await p.prices();
        if (!rows.length) throw new Error("the models list was empty");
        if (p.catalogKey?.() !== at) throw new Error("the provider's login changed while its list loaded");
        list = new Map(rows.map((m) => [m.id, m]));
        key = at;
        await store?.save(p.id, at ?? "", rows).catch((e: unknown) => log("saving the model prices failed", { provider: p.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) }));
      } catch (e) {
        log("model prices refresh failed", { provider: p.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
      }
    })().finally(() => {
      pending = undefined;
    }));
  const loaded = () => list !== undefined && key === p.catalogKey?.();
  return {
    refresh,
    async hydrate() {
      if (!store || loaded()) return;
      const at = account();
      try {
        const raw = await store.load(p.id, at);
        // Nothing saved is a first install; a copy that does not parse is said, and the list loads from the provider.
        if (raw === undefined || raw === null) return;
        const kept = StoredCatalog.safeParse(raw);
        if (!kept.success) {
          log("the saved model prices are unreadable: ignored", { provider: p.id });
          return;
        }
        if (!loaded() && account() === at) {
          list = new Map(kept.data.map((m) => [m.id, catalogModel(m)]));
          key = p.catalogKey?.();
        }
      } catch (e) {
        log("reading the saved model prices failed", { provider: p.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
      }
    },
    lookup(id) {
      if (list && loaded()) return list.get(id) ?? "unlisted";
      void refresh();
      return "cold";
    },
    list() {
      if (list && loaded()) return [...list.values()];
      void refresh();
      return "cold";
    },
  };
}
