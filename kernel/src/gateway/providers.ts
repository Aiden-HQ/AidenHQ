// The model providers (config/providers.json, compiled from the modules' providers.models) and the instance's one active
// provider (data/kernel/provider.json). A provider module's adapter is the only code that talks to its vendor: the gateway
// keeps identity, reservations, settlement, caps, retries, pause and the concurrency limit (lib.ts). The first entry is the
// provider of an install with no provider.json (providers.json's `default: true`), with its own suggested picks.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROLE_ID, type CatalogModel, type Picks, type PriceLookup, type ProviderError, type ProviderState, type Route, type Usage } from "../../sdk/src/provider.ts";

export type { CatalogModel, Picks, ProviderState, Route, Usage };
type Log = (msg: string, fields?: Record<string, unknown>) => void;

export interface Adapter {
  id: string;
  billing: "metered" | "plan";
  /** The box engine agent jobs use on this provider: one for every profile, or one per profile (a session's takes live input). */
  engine: string | EngineByProfile;
  routes: Route[];
  /** At most `max` calls at once; `interactive` of them kept for the chat lane and the board's aside. */
  concurrency?: { max: number; interactive: number };
  /** Why it can't take a call now (no key, not signed in), else undefined. */
  unready(): string | undefined;
  catalog(): Promise<CatalogModel[]>;
  /** The reservation prices of these ids on this route. */
  price(route: Route, ids: string[]): Promise<PriceLookup>;
  suggest(c: CatalogModel[]): Picks;
  invoke(route: Route, body: Record<string, unknown>, o: { signal: AbortSignal; headers: Record<string, string> }): Promise<Response>;
  /** A vendor error (a non-2xx answer's body, or an in-band error event's data) → its kind; runs before any retry decision. */
  classify(status: number, text: string): ProviderError | undefined;
  /** One Responses call of at least 16 output tokens. */
  probe(model: string): Promise<true | ProviderError>;
  /** What a cut-off call's generation cost, from the vendor's record of it. */
  trueUp?(gen: string): Promise<Usage | undefined>;
  /** Where the owner manages the plan's usage (the quota notice links it). */
  manageUrl?: string;
  close?(): void;
}

/** An engine per job profile, `default` for the profiles it doesn't name (admission.ts engineFor). */
export type EngineByProfile = { default: string } & Partial<Record<"crew" | "engineer" | "check" | "session", string>>;

export type AdapterDeps = {
  secret(n: string): string;
  saveSecret(n: string, v: string): void;
  /** The kernel's setting (its environment and the checkout's .env), or `fallback`. */
  env(name: string, fallback: string): string;
  log: Log;
  now(): number;
  /** A process in a standing box (`docker exec -i`). */
  boxSpawn(box: string, argv: string[], env?: Record<string, string>): ChildProcessWithoutNullStreams;
};
/** config/providers.json: by id, each provider's module, its folder (from the product root) and its adapter and sign-in files. */
export type ProviderEntry = { id: string; module: string; dir: string; adapter: string; signin?: string; label?: string; default?: boolean };

/**
 * Every provider module's adapter, the default one first. A module's adapter file exports createAdapter(deps). None (no
 * provider module enabled, or nothing compiled yet): the kernel starts and every model call answers 503.
 */
export async function loadAdapters(file: string, productDir: string, deps: AdapterDeps): Promise<Adapter[]> {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const entries = Object.values(JSON.parse(text) as Record<string, ProviderEntry>).sort((a, b) => Number(Boolean(b.default)) - Number(Boolean(a.default)));
  const out: Adapter[] = [];
  for (const e of entries) {
    const mod = (await import(pathToFileURL(join(productDir, e.dir, e.adapter)).href)) as { createAdapter?: (d: AdapterDeps) => Adapter };
    if (typeof mod.createAdapter !== "function") throw new Error(`provider ${e.id}: ${e.adapter} exports no createAdapter`);
    const a = mod.createAdapter(deps);
    if (a.id !== e.id) throw new Error(`provider ${e.id}: its adapter says it is ${a.id}`);
    out.push(a);
  }
  return out;
}

/** The state of an install without provider.json: the default provider with its suggested picks. */
export const defaultState = (a: Adapter): ProviderState => ({ provider: a.id, picks: { [a.id]: a.suggest([]) } });

/**
 * provider.json, re-read when it changes. Missing: `fallback`. Unreadable or malformed: a throw (never a silent switch of
 * provider).
 */
export function providerFile(file: string, fallback: () => ProviderState) {
  let cache: { mtimeMs: number; size: number; v: ProviderState } | undefined;
  const read = (): ProviderState => {
    let st;
    try { st = statSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback(); throw e; }
    if (!cache || cache.mtimeMs !== st.mtimeMs || cache.size !== st.size) cache = { mtimeMs: st.mtimeMs, size: st.size, v: readProvider(file) };
    return cache.v;
  };
  return {
    read,
    /** Only the kernel writes it (the model step, the switch, a pause), owner-readable only. */
    write(s: ProviderState) { writeFileSync(file, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 }); cache = undefined; },
  };
}

export function readProvider(file: string): ProviderState {
  const j = JSON.parse(readFileSync(file, "utf8")) as ProviderState;
  if (!j || typeof j.provider !== "string" || !j.provider || !j.picks || typeof j.picks !== "object") throw new Error(`${file}: not a provider state ({provider, picks})`);
  return j;
}

/** A `role:` id → the active provider's pick for it (chat: default's when the provider names none); any other id as it is. */
export function resolveRole(s: ProviderState, model: string): { model: string; effort?: string } {
  const m = ROLE_ID.exec(model);
  if (!m) return { model };
  const picks = s.picks[s.provider];
  const p = m[1] === "chat" ? (picks?.chat ?? picks?.default) : picks?.[m[1] as "default" | "checker" | "advisor"];
  if (!p?.model) throw new Error(`provider ${s.provider} has no ${m[1]} pick`);
  return { model: p.model, ...(p.effort ? { effort: p.effort } : {}) };
}
