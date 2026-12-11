import { z } from "zod";
import type { HostApi } from "./module.ts";

// `maintainer_repos`: the repos the Maintainer looks after (issues only; pull requests are Ship's), each duty opt-in. Parsed by the github module's tools and by the Maintainer's handlers (which read the setting, `read_by: [maintainer]`, and make no tool call).

export const AGENT_FIX = "agent-fix";
// Fixed decision-flow labels: an issue asking for new or changed behaviour waits on a trusted collaborator's decision, and that
// collaborator's `agent-build` is their word that it may be built as written.
export const DECISION_LABEL = "needs-decision";
export const BUILD_LABEL = "agent-build";
// The only reasons an issue waits on the owner: real authority. Engineering choices are the fleet's to make.
export const AUTHORITIES = ["money", "credential", "security_tradeoff", "user_visible"] as const;
// Roles that may vouch for a label: never wider than write; a repo's `trusted` picks from them (default admin, maintain).
export const TRUST_ROLES = ["admin", "maintain", "write"] as const;
export const TRIAGE = ["off", "new", "new+backlog"] as const;
export const ACTIONS = ["comment", "label", "close"] as const;
export const VERDICTS = ["duplicate", "invalid", "fixed"] as const;
export const VERDICT_LABELS: Record<(typeof VERDICTS)[number], string> = { duplicate: "duplicate", invalid: "invalid", fixed: "fixed" };
const PROTECTED_LABELS = ["roadmap", "wip", "blocked"];
export const TRIAGE_CAP_PER_AUTHOR_DAY = 5;
// A stranger's spam takes no verdict: this ceiling bounds the triage runs still unanswered, whoever sent them.
export const TRIAGE_ADMISSION_PER_AUTHOR_DAY = 20;

const label = z.string().regex(/^[^\p{Cc}$]{1,50}$/u, "a label is 1-50 characters");
const days = z.number().int().min(1).nullable();
const Entry = z.strictObject({
  repo: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "repo must be owner/name"),
  fixes: z.boolean().default(true),
  security_prs: z.boolean().default(false),
  triage: z.enum(TRIAGE).default("new"),
  features: z.boolean().default(false),
  actions: z.strictObject({ duplicate: z.enum(ACTIONS).default("label"), invalid: z.enum(ACTIONS).default("label"), fixed: z.enum(ACTIONS).default("label") }).default({ duplicate: "label", invalid: "label", fixed: "label" }),
  no_reply_days: days.default(null),
  inactive_issue_days: days.default(null),
  triage_cap_per_author_day: z.number().int().min(1).default(TRIAGE_CAP_PER_AUTHOR_DAY),
  fix_label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,49}$/, "fix_label is 1-50 letters, digits, spaces or ._:-").default(AGENT_FIX),
  trusted: z.array(z.enum(TRUST_ROLES)).min(1).default(["admin", "maintain"]),
  protected_labels: z.array(label).default(PROTECTED_LABELS),
});
const List = z.array(z.union([z.string(), z.unknown()]).transform((e) => (typeof e === "string" ? { repo: e } : e)).pipe(Entry));

export type MaintainedRepo = z.infer<typeof Entry> & { owner: string; name: string };

const Setting = z.strictObject({ repos: z.array(z.unknown()) });

/** The entries a setting value holds, each as written. */
export function entriesOf(value: unknown): unknown[] {
  const s = Setting.safeParse(value);
  return s.success ? s.data.repos : [];
}

/** The setting's value, `{ repos: [...] }`: each entry is an `{ repo, … }` object or a bare "owner/name". A malformed value throws naming the problem, so every tool refuses rather than act on a misread one. */
export function parseRepos(value: unknown): MaintainedRepo[] {
  if (value === undefined || value === null) return [];
  const shape = Setting.safeParse(value);
  if (!shape.success) throw new Error("maintainer_repos is { repos: [ { repo: owner/name, … } ] }");
  const parsed = List.safeParse(shape.data.repos);
  if (!parsed.success) throw new Error(`maintainer_repos: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const seen = new Set<string>();
  return parsed.data.map((e) => {
    const [owner = "", name = ""] = e.repo.split("/");
    const key = e.repo.toLowerCase();
    if (seen.has(key)) throw new Error(`maintainer_repos: ${e.repo} is listed twice`);
    seen.add(key);
    if ([...Object.values(VERDICT_LABELS), DECISION_LABEL, BUILD_LABEL].includes(e.fix_label.toLowerCase())) throw new Error(`maintainer_repos: fix_label ${e.fix_label} is a label the Maintainer uses for something else`);
    return { ...e, owner, name };
  });
}


/** Whether a label is `target`: the two fixed decision-flow labels match exactly (the owner's word is `agent-build`, not a case variant); a repo's own label keeps GitHub's case-insensitive reading. */
export function labelIs(label: string, target: string): boolean {
  return target === BUILD_LABEL || target === DECISION_LABEL ? label === target : label.toLowerCase() === target.toLowerCase();
}

/** The maintained repos as the install lists them now: the `maintainer_repos` setting through `parseRepos`, no tool call (an event delivery makes none). A value that doesn't parse throws naming the problem. */
export async function readMaintainedRepos(ctx: HostApi): Promise<MaintainedRepo[]> {
  const got = z.object({ maintainer_repos: z.object({ value: z.unknown() }).optional() }).parse(await ctx.host("settings.read", { keys: ["maintainer_repos"] }));
  return parseRepos(got.maintainer_repos?.value);
}
