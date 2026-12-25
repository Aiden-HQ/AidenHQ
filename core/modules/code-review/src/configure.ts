// Watching and unwatching repos, and tuning one: the one change to `settings.code_review`. The owner's page calls
// `code_review_propose`, a read that returns it for the Board's Save bar to apply; an agent's `code_review_configure` saves
// through the kernel's `settings.save`, which holds it to the setting's writers.
import type { HostApi } from "@aidenhq/core-sdk";
import { canonicalSetting, readConfig } from "./config.ts";
import { readSettingRow } from "./settings.ts";
import { isMap, repoName, REPO_EXAMPLE } from "@aidenhq/core-sdk";

const WATCH_FIELDS = ["repo", "preset", "repo_class", "drafts", "forks", "rules", "by_tier", "ignore", "max_nits"];

/** The change a call asks for, computed against the live setting: the whole next value and the revision it is based on. */
async function plan(input: unknown, ctx: HostApi) {
  const watch = isMap(input) && Array.isArray(input.watch) ? input.watch : [];
  const unwatch = isMap(input) && Array.isArray(input.unwatch) ? input.unwatch : [];
  const { value, rev } = await readSettingRow(ctx, "code_review");
  if (!watch.length && !unwatch.length) return { empty: true as const };
  const doc = isMap(value) ? value : {};
  // One identity per repo: an entry stored by its address (`https://github.com/acme/api`) is the repo it names, written back as owner/name.
  const idOf = (repo: unknown) => (repoName(repo) ?? String(repo)).toLowerCase();
  let repos = (Array.isArray(doc.repos) ? doc.repos : []).filter(isMap).map((e) => (repoName(e.repo) === undefined ? e : { ...e, repo: idOf(e.repo) }));
  // A stopped repo stays named in `off`, so the fleet's org's repos are not added again; watching it again takes it out.
  let off = (Array.isArray(doc.off) ? doc.off : []).map(idOf);
  for (const r of unwatch) {
    const name = repoName(r)?.toLowerCase();
    if (name === undefined) throw new Error(`unwatch names repos as owner/name, for example ${REPO_EXAMPLE}`);
    repos = repos.filter((e) => idOf(e.repo) !== name);
    if (!off.includes(name)) off.push(name);
  }
  for (const w of watch) {
    if (!isMap(w) || repoName(w.repo) === undefined) throw new Error(`watch names each repo as { repo: owner/name, … }, for example ${REPO_EXAMPLE}`);
    const extra = Object.keys(w).filter((k) => !WATCH_FIELDS.includes(k));
    if (extra.length) throw new Error(`watch takes ${WATCH_FIELDS.join(", ")}, not ${extra.join(", ")} `);
    const name = repoName(w.repo)!.toLowerCase();
    off = off.filter((o) => o !== name);
    // A field left out keeps the repo's value, or the default for a repo not watched yet.
    const at = repos.findIndex((e) => idOf(e.repo) === name);
    const was: Record<string, unknown> = { ...(at >= 0 ? repos[at] : {}) };
    const { by_tier, rules, ...rest } = w;
    // by_tier merges per tier over what the entry has (a tier's given fields replace those, the others keep theirs; null drops the tier's own fields,
    // the preset's again); rules null returns to the default rules.
    if (by_tier !== undefined) {
      if (!isMap(by_tier)) throw new Error("by_tier is a map of tier to { on_open?, on_push?, push_rounds? }");
      const by: Record<string, unknown> = isMap(was.by_tier) ? { ...was.by_tier } : {};
      for (const [t, v] of Object.entries(by_tier)) {
        if (v === null) delete by[t];
        else if (isMap(v)) by[t] = { ...(isMap(by[t]) ? by[t] : {}), ...v };
        else throw new Error(`by_tier.${t} is { on_open?, on_push?, push_rounds? }, or null`);
      }
      if (Object.keys(by).length) was.by_tier = by;
      else delete was.by_tier;
    }
    if (rules === null) delete was.rules;
    else if (rules !== undefined) was.rules = rules;
    const next = { ...was, ...rest, repo: name };
    if (at >= 0) repos[at] = next;
    else repos.push(next);
  }
  const { off: _off, ...others } = doc;
  const next = canonicalSetting({ ...others, repos, ...(off.length ? { off } : {}) }).value;
  const bad = readConfig(next).errors;
  if (bad.length) throw new Error(`that wouldn't work: ${bad.join("; ")}`);
  const names = [...watch.flatMap((w) => (isMap(w) ? [`watch ${String(w.repo)}`] : [])), ...unwatch.map((r) => `unwatch ${String(r)}`)];
  return { empty: false as const, next, rev, names, same: JSON.stringify(next) === JSON.stringify(doc) };
}

/** `code_review_propose`: the owner's page asks for nothing to put its draft down, and the proposal on the Save bar is cleared. */
export async function propose(input: unknown, ctx: HostApi) {
  const p = await plan(input, ctx);
  if (p.empty) return { changes: ["no changes"], _aidenhq: { settings_change: [] } };
  return { changes: p.same ? ["no changes"] : p.names, _aidenhq: { settings_change: p.same ? [] : [{ kind: "setting", key: "code_review", value: p.next, base: p.rev }] } };
}

export async function configure(input: unknown, ctx: HostApi) {
  const p = await plan(input, ctx);
  if (p.empty) throw new Error("say what to change: { watch: [{ repo, preset?, repo_class?, drafts?, forks?, rules?, by_tier?, ignore?, max_nits? }], unwatch: [repo] }");
  // Watching or unwatching a repo changes what gates its merges: only a request from the owner may, whatever the agent is told.
  if (ctx.call.ref?.authority !== "owner") throw new Error("only the owner's request changes which repos code review watches");
  const saved = await ctx.host("settings.save", { changes: [{ key: "code_review", value: p.next, base: p.rev }] });
  return { saved, changes: p.names };
}
