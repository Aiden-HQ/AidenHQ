// The gateway as main.ts wires it, on OpenRouter (its module's adapter at `upstream`, priced from `modelsUrl`), with the
// provider state beside the ledger (none written: an install that never chose a provider).
import { dirname, join } from "node:path";
import type { Route } from "../sdk/src/provider.ts";
import { createGateway } from "../src/gateway/lib.ts";
import { PICKS, createAdapter } from "../../modules/models-openrouter/src/adapter.ts";

type Opts = Omit<Parameters<typeof createGateway>[0], "stateFile" | "adapters"> & { upstream?: string; modelsUrl?: string; priceRetryMs?: number[]; stateFile?: string };

export const openrouter = (o: { secret: (n: string) => string; upstream?: string; modelsUrl?: string; priceRetryMs?: number[]; now?: () => number; log?: (m: string, f?: Record<string, unknown>) => void }) =>
  createAdapter({ secret: o.secret, log: o.log ?? (() => {}), now: o.now ?? Date.now, env: (_n, f) => f }, { upstream: o.upstream ?? "http://127.0.0.1:9/api/v1", ...(o.modelsUrl ? { modelsUrl: o.modelsUrl } : {}), ...(o.priceRetryMs ? { priceRetryMs: o.priceRetryMs } : {}) });

export function gateway({ upstream, modelsUrl, priceRetryMs, stateFile, ...o }: Opts) {
  return createGateway({ ...o, stateFile: stateFile ?? join(dirname(o.dbFile), "provider.json"), adapters: [openrouter({ secret: o.secret, upstream, modelsUrl, priceRetryMs, now: o.now, log: o.log })] });
}

/** Admission's view of an install that never chose a provider: OpenRouter, metered, with its suggested picks. */
export const OPENROUTER_ACTIVE = { state: { provider: "openrouter", picks: { openrouter: PICKS } }, billing: "metered" as const, engine: "codex-openrouter", routes: ["responses", "chat/completions"] as Route[], catalog: [] as string[] };
