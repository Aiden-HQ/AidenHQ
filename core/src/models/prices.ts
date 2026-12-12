import { z } from "zod";
import { CatalogModel, type Log, type Provider } from "./types.ts";

/** Reserved for a model whose list names no smaller ceiling: some lists run to 943,718, and one such call would hold a whole limit's room. */
export const MAX_OUTPUT = 131_072;
/** Bounded output never goes under this, whatever the room. */
export const MIN_OUTPUT = 1024;
const StoredCatalog = z.array(CatalogModel).min(1);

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
          list = new Map(kept.data.map((m) => [m.id, m]));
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
