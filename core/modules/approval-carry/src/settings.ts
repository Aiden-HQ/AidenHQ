// The module's one setting, `approval_carry`: { repos: { "<owner/name>": { enabled, mode, model } } }. Nothing else is tunable.
import { z, type HostApi } from "@aidenhq/core-sdk";
import type { Mode } from "./decide.ts";

export const DEFAULT_MODEL = "~deepseek/deepseek-flash-latest";
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const MODEL = /^(~?[\w.-]+\/[\w.:~-]+|role:(default|checker|advisor)|[\w.:-]{1,100})$/;

const Entry = z.strictObject({ enabled: z.boolean(), mode: z.enum(["observe", "enforce"]).default("observe"), model: z.string().regex(MODEL).default(DEFAULT_MODEL) });
const Setting = z.strictObject({ repos: z.record(z.string(), Entry).default({}) });
export type RepoSetting = { enabled: boolean; mode: Mode; model: string };

/** The setting's problems as words (an empty list is a valid setting): a repo is owner/name, a mode observe or enforce, a model an id or role. */
export function validate(raw: unknown): string[] {
  const r = Setting.safeParse(raw ?? {});
  const problems = r.success ? [] : r.error.issues.map((i) => `${i.path.join(".") || "approval_carry"}: ${i.message}`);
  const repos = r.success ? Object.keys(r.data.repos) : [];
  return [...problems, ...repos.filter((k) => !REPO.test(k)).map((k) => `${k} is not owner/name`)];
}

/** One repo's entry (matched case-insensitively), or null when the repo has none or the setting does not parse. */
export function repoSetting(raw: unknown, repo: string): RepoSetting | null {
  const r = Setting.safeParse(raw ?? {});
  if (!r.success) return null;
  const hit = Object.entries(r.data.repos).find(([k]) => k.toLowerCase() === repo.toLowerCase());
  return hit ? hit[1] : null;
}

/** Every listed repo with its entry, keys lowercased. */
export function allRepos(raw: unknown): Record<string, RepoSetting> {
  const r = Setting.safeParse(raw ?? {});
  return r.success ? Object.fromEntries(Object.entries(r.data.repos).map(([k, v]) => [k.toLowerCase(), v])) : {};
}

/** The setting's value with the revision it was read at (0 when unset): a verdict is bound to that revision. */
export async function readSetting(ctx: HostApi): Promise<{ value: unknown; rev: number }> {
  const got = z.record(z.string(), z.object({ value: z.unknown(), rev: z.number().optional() }).optional()).parse(await ctx.host("settings.read", { keys: ["approval_carry"] }));
  return { value: got.approval_carry?.value, rev: got.approval_carry?.rev ?? 0 };
}
