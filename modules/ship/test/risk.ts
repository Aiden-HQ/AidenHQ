// Test helpers: code review's verdict for a classified head and the Risk ship reads from it (full preset: every tier approves and merges).
import { riskOf, type Verdict } from "../service/src/safe.ts";
import { PRESETS, type Tier } from "../service/src/settings.ts";

export const verdict = (tier: Tier = "standard", o: Partial<Verdict> = {}): Verdict => ({
  verdict: "pass", reasons: [], requires_review: true, tier: { state: "classified", tier, rule: 0, why: "a test" }, policy: "p1", kind: "completed", reviewed: "h", ...o,
});
export const RISK = riskOf(PRESETS.full, verdict());
/** A kernel mock with `raw` beside `call`, as the SDK client has it: Ship files writes with `raw` to read the refusal whole. */
export const withRaw = <K extends { call(method: string, path: string, body?: unknown): Promise<any> }>(k: K) => ({ ...k, raw: async (method: string, path: string, body?: unknown) => ({ status: 200, json: await k.call(method, path, body) }) });
