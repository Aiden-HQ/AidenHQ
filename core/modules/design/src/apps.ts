// The apps the UI Reviewer tests (settings.ui_testing), checked whole. Copied from modules/design/service/src/passes.ts
// (both copies take any fix until phase 9).
import { z } from "@aidenhq/core-sdk";

export const MODES = ["read", "test-write", "any"] as const;
export type Mode = (typeof MODES)[number];
export const DEPTHS = ["scan", "signed-in", "tester"] as const;
export type Depth = (typeof DEPTHS)[number];
const SCHEDULES = ["on-request", "after-deploy", "always"] as const;
const SPEND = {
  scan: { depth: "scan", fixes: 0, clicking: 0, design: undefined },
  standard: { depth: "tester", fixes: 3, clicking: 1, design: undefined },
  thorough: { depth: "tester", fixes: 5, clicking: 2, design: "role:advisor" },
} as const satisfies Record<string, { depth: Depth; fixes: number; clicking: number; design: string | undefined }>;
const MODEL = /^~?[\w.-]+\/[\w.:~-]{1,100}$/;
const model = z.string().regex(MODEL, "an OpenRouter model id");

const AppSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "lowercase letters, digits and -, 2-31 long, starting with a letter"),
  url: z.string().refine((u) => /^https?:\/\//.test(u) && URL.canParse(u), "an http(s) address"),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name").optional(),
  aidenhq_app: z.boolean().optional(),
  live_mode: z.enum(MODES).default("read"),
  schedule: z.enum(SCHEDULES).default("on-request"),
  day_cap_usd: z.number().min(0).max(100).default(5),
  spend: z.enum(["scan", "standard", "thorough"]).default("standard"),
  models: z.strictObject({ design: model.optional(), fixes: model.optional(), clicking: model.optional() }).default({}),
  recording: z.boolean().default(false),
});
export type App = z.infer<typeof AppSchema>;

/** The most a pass on this app may do: an AidenHQ app is always read-only whatever its `live_mode` says (owner, 2026-11-26). */
export const ceiling = (a: App): Mode => (a.aidenhq_app === true ? "read" : a.live_mode);
export const depthOf = (a: App): Depth => SPEND[a.spend].depth;
/** A pass's budget: the spend mode's fixes and clicking passes, at the depth asked (scan does neither, signed-in never clicks, tester clicks at least once). */
export function budgetOf(a: App, depth: Depth): { fixes: number; clicking: number } {
  const s = SPEND[a.spend];
  if (depth === "scan") return { fixes: 0, clicking: 0 };
  return { fixes: s.fixes, clicking: depth === "tester" ? Math.max(1, s.clicking) : 0 };
}

/** Each entry that holds, and one sentence per entry that doesn't (`apps[i]: <field> <what it must be>`). */
export function readApps(raw: unknown): { apps: App[]; errors: string[] } {
  const given = typeof raw === "object" && raw !== null && "apps" in raw ? raw.apps : undefined;
  if (given === undefined) return { apps: [], errors: [] };
  if (!Array.isArray(given)) return { apps: [], errors: ["apps is a list of { name, url, repo?, aidenhq_app?, live_mode, schedule, day_cap_usd, spend, models, recording }"] };
  const apps: App[] = [];
  const errors: string[] = [];
  for (const [i, e] of given.entries()) {
    const r = AppSchema.safeParse(e);
    if (!r.success) {
      errors.push(...r.error.issues.map((x) => `apps[${i}]: ${x.path.join(".") || "entry"} ${x.message}`));
    } else if (apps.some((x) => x.name === r.data.name)) errors.push(`apps[${i}]: ${r.data.name} is listed twice`);
    else apps.push(r.data);
  }
  return { apps, errors };
}
