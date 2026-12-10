import { RepoInput, repoName, z, type HostApi } from "@aidenhq/core-sdk";
import { github } from "./github.ts";

// The Maintainer's settings tools. The repo list is the github module's setting `maintainer_repos`: `maintainer_config` reads
// it through the github tool, `maintainer_configure` proposes one change as a typed settings change the owner saves from the
// Maintainer page (the github module's own `hook:validate` holds the whole list to its rules). Nothing is filed here.

export const FIELDS = ["fixes", "security_prs", "triage", "features", "actions", "no_reply_days", "inactive_issue_days", "triage_cap_per_author_day", "fix_label", "trusted", "protected_labels"];
const Entry = z.record(z.string(), z.unknown());
const Listed = z.object({ set: z.array(z.unknown()), repos: z.array(Entry), defaults: z.unknown() });
// A repo is named in any form people paste (owner/name, its GitHub address); the change works on the canonical owner/name.
const asRepo = (v: string) => repoName(v) ?? v;
const uniqueRepos = (repos: Record<string, Record<string, unknown>>) => {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(repos)) {
    const name = asRepo(k);
    if (Object.keys(out).some((o) => o.toLowerCase() === name.toLowerCase())) throw new Error(`${name} is named twice in edits: give each repo once`);
    out[name] = v;
  }
  return out;
};
const Change = z
  .strictObject({ edits: z.strictObject({ repos: z.record(z.string(), Entry) }).optional(), add: z.array(RepoInput).optional(), remove: z.union([z.string(), z.array(z.string())]).optional() })
  .transform((c) => ({
    ...c,
    ...(c.edits ? { edits: { repos: uniqueRepos(c.edits.repos) } } : {}),
    ...(c.remove === undefined ? {} : { remove: Array.isArray(c.remove) ? c.remove.map(asRepo) : asRepo(c.remove) }),
  }));

const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
const entryOf = (e: unknown): Record<string, unknown> => (typeof e === "string" ? { repo: e } : Entry.parse(e));

async function listed(ctx: HostApi) {
  return Listed.parse(await github(ctx, "github_maintained_repos", {}));
}

export async function maintainerConfig(_input: unknown, ctx: HostApi): Promise<unknown> {
  const l = await listed(ctx);
  const set = l.set.map(entryOf);
  return { repos: l.repos.map((effective) => ({ repo: effective.repo, set: Object.fromEntries(Object.entries(set.find((s) => same(s.repo, String(effective.repo))) ?? {}).filter(([k]) => k !== "repo")), effective })), defaults: l.defaults };
}

/** The list after the change: repos added (every default), removed, or fields set (null puts a field back to its default). Only a listed repo changes. */
export function applyChange(list: Record<string, unknown>[], c: z.infer<typeof Change>): { value: Record<string, unknown>[]; summary: string[] } {
  let value = list;
  const summary: string[] = [];
  for (const repo of c.add ?? []) {
    if (value.some((e) => same(e.repo, repo))) throw new Error(`${repo} is already listed`);
    value = [...value, { repo }];
    summary.push(`${repo}: added to the Maintainer`);
  }
  for (const gone of c.remove === undefined ? [] : [c.remove].flat()) {
    if (!value.some((e) => same(e.repo, gone))) throw new Error(`${gone} isn't listed`);
    value = value.filter((e) => !same(e.repo, gone));
    summary.push(`${gone}: removed from the Maintainer`);
  }
  for (const [repo, fields] of Object.entries(c.edits?.repos ?? {})) {
    const bad = Object.keys(fields).filter((k) => !FIELDS.includes(k));
    if (bad.length) throw new Error(`fields are ${FIELDS.join(", ")}, not ${bad.join(", ")}`);
    if (!value.some((e) => same(e.repo, repo))) throw new Error(`${repo} isn't listed: add it first`);
    value = value.map((e) => {
      if (!same(e.repo, repo)) return e;
      const merged = { ...e, ...fields };
      for (const k of FIELDS) if (merged[k] === null) delete merged[k];
      return merged;
    });
    if (Object.keys(fields).length) summary.push(`${repo}: ${Object.entries(fields).map(([k, v]) => (v === null ? `${k} back to default` : `${k} ${JSON.stringify(v)}`)).join(", ")}`);
  }
  if (!summary.length) throw new Error("say what to change: fields, a repo to add or a repo to remove");
  return { value, summary };
}

export async function maintainerConfigure(input: unknown, ctx: HostApi): Promise<unknown> {
  const change = Change.parse(input);
  // The owner's page takes back its last edit with nothing to change: the proposal clears, the Board's bar goes away.
  if (!change.add?.length && [change.remove ?? []].flat().length === 0 && Object.values(change.edits?.repos ?? {}).every((f) => Object.keys(f).length === 0)) return { changes: [], _aidenhq: { settings_change: [] } };
  const { value, summary } = applyChange((await listed(ctx)).set.map(entryOf), change);
  return { changes: summary, _aidenhq: { settings_change: [{ kind: "setting", key: "maintainer_repos", value: { repos: value } }] } };
}
