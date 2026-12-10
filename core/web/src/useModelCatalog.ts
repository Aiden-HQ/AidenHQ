// The active provider's priced models for the model picker (GET /api/models). Kept for ten minutes per provider; a picker asks again
// when it opens (`refresh`), which re-reads a stale list, or retries a failed one at most once a minute. null while the first read
// is under way (or the active provider isn't known yet); [] when it can't be read (the picker then offers its recommended models only);
// a failed refresh keeps the last list. The kernel answers for its active provider only, so a list is offered only to a caller
// whose active provider it is: after a provider switch the old provider's models are never shown.
import { useCallback, useEffect, useRef, useState } from "react";
import { providerApi } from "./kernel-provider";
import type { CatalogModel } from "./shared/model-catalog";

const FRESH_MS = 600_000, RETRY_MS = 60_000;
const kept = new Map<string, { models: CatalogModel[]; at: number }>();
const loading = new Map<string, Promise<CatalogModel[]>>();
const failedAt = new Map<string, number>();
let latest: string | undefined;

/** `provider` null: whichever provider the kernel has active (a module page's picker, which names none). */
function load(want: string | null): Promise<CatalogModel[]> {
  const provider = want ?? latest ?? "";
  const have = kept.get(provider);
  if (have && Date.now() - have.at < FRESH_MS) return Promise.resolve(have.models);
  if (Date.now() - (failedAt.get(provider) ?? 0) < RETRY_MS) return Promise.resolve(have?.models ?? []);
  let p = loading.get(provider);
  if (!p) {
    p = providerApi.models().then((r) => {
      // An empty list is a gateway still loading: asked again.
      if (!r.models.length) throw new Error("empty");
      kept.set(r.provider, { models: r.models, at: Date.now() });
      latest = r.provider;
      // The answer is the kernel's active provider's: a caller on another one (the switch hasn't reached it yet) gets no list.
      return want === null || r.provider === provider ? r.models : [];
    }).catch(() => ((failedAt.set(provider, Date.now())), have?.models ?? [])).finally(() => void loading.delete(provider));
    loading.set(provider, p);
  }
  return p;
}

/** The active provider's models for a page that names no provider (a module page's picker); [] when they can't be read. */
export const activeCatalog = () => load(null);

/** The provider whose list was read last (a picker names it where a saved model isn't on the list: dormant on it); undefined until a list is read. */
export const catalogProvider = () => latest;

/** For tests: forget every kept list. */
export function resetModelCatalogForTest() {
  kept.clear(); loading.clear(); failedAt.clear(); latest = undefined;
}

export function useModelCatalog(provider: string | null): [CatalogModel[] | null, () => void] {
  const [seen, setSeen] = useState<{ provider: string | null; models: CatalogModel[] | null }>({ provider, models: provider ? kept.get(provider)?.models ?? null : null });
  // A read that lands after the provider switched is dropped: only the current provider's answer is kept.
  const current = useRef(provider);
  current.current = provider;
  const refresh = useCallback(() => void (provider && load(provider).then((models) => current.current === provider && setSeen({ provider, models }))), [provider]);
  useEffect(() => {
    let live = true;
    if (provider) void load(provider).then((models) => live && setSeen({ provider, models }));
    return () => { live = false; };
  }, [provider]);
  // A list read for another provider is never offered.
  return [seen.provider === provider ? seen.models : null, refresh];
}
