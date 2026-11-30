// OpenRouter's text models for the model picker (the kernel's gateway holds the list). Kept for ten minutes; a picker asks again
// when it opens (`refresh`), which re-reads a stale list, or retries a failed one at most once a minute. null while the first read
// is under way; [] when it can't be read (the picker then offers its recommended models only); a failed refresh keeps the last list.
import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import type { CatalogModel } from "../../src/model-catalog";

const FRESH_MS = 600_000, RETRY_MS = 60_000;
let kept: { models: CatalogModel[]; at: number; provider?: string } | undefined;
let loading: Promise<CatalogModel[]> | undefined;
let failedAt = 0;

function load(provider?: string): Promise<CatalogModel[]> {
  // A list read for another provider is not this one's.
  if (kept && provider && kept.provider && kept.provider !== provider) kept = undefined;
  if (kept && Date.now() - kept.at < FRESH_MS) return Promise.resolve(kept.models);
  if (Date.now() - failedAt < RETRY_MS) return Promise.resolve(kept?.models ?? []);
  return (loading ??= api.modelCatalog(provider).then((r) => {
    // An empty list is a gateway still loading: asked again.
    if (!r.models.length) throw new Error("empty");
    kept = { models: r.models, at: Date.now(), ...(r.provider ? { provider: r.provider } : {}) };
    return r.models;
  }).catch(() => ((failedAt = Date.now()), kept?.models ?? [])).finally(() => (loading = undefined)));
}

/** The provider whose list that is (a picker names it where a saved model isn't on the list: dormant on it); undefined until the list is read. */
export const catalogProvider = () => kept?.provider;

export function useModelCatalog(provider?: string): [CatalogModel[] | null, () => void] {
  const [catalog, setCatalog] = useState<CatalogModel[] | null>(kept?.models ?? null);
  const refresh = useCallback(() => void load(provider).then(setCatalog), [provider]);
  useEffect(() => {
    let live = true;
    // The active provider changed under a list read before: none is shown until its own arrives.
    if (kept && provider && kept.provider && kept.provider !== provider) setCatalog(null);
    void load(provider).then((m) => live && setCatalog(m));
    return () => { live = false; };
  }, [provider]);
  return [catalog, refresh];
}
