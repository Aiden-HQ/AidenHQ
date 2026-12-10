// Watching and unwatching repos, and tuning one: the one change to `settings.code_review`. The owner's page only proposes it
// (the Board's Save bar applies it); an agent's call saves through the kernel's `settings.save`, which holds it to the
// setting's writers.
import type { HostApi } from "@aidenhq/core-sdk";
import { readConfig } from "./config.ts";
import { readSettingRow } from "./settings.ts";
import { isMap, repoName, REPO_EXAMPLE } from "@aidenhq/core-sdk";

const WATCH_FIELDS = ["repo", "preset", "repo_class", "drafts", "forks", "rules", "by_tier", "ignore", "max_nits"];

export async function configure(input: unknown, ctx: HostApi) {
  const watch = isMap(input) && Array.isArray(input.watch) ? input.watch : [];
  const unwatch = isMap(input) && Array.isArray(input.unwatch) ? input.unwatch : [];
  const { value, rev } = await readSettingRow(ctx, "code_review");
  // The owner's page asks for nothing to put its draft down: the proposal on the Save bar is cleared (an agent is told to say what to change).
  if (!watch.length && !unwatch.length) {
    if (!ctx.call.ref) return { changes: ["no changes"], _aidenhq: { settings_change: [] } };
    throw new Error("say what to change: { watch: [{ repo, preset?, repo_class?, drafts?, forks?, rules?, by_tier?, ignore?, max_nits? }], unwatch: [repo] }");
  }
  const doc = isMap(value) ? value : {};
  let repos = (Array.isArray(doc.repos) ? doc.repos : []).filter(isMap);
  for (const r of unwatch) {
    const name = repoName(r)?.toLowerCase();
    if (name === undefined) throw new Error(`unwatch names repos as owner/name, for example ${REPO_EXAMPLE}`);
    repos = repos.filter((e) => String(e.repo).toLowerCase() !== name);
  }
  for (const w of watch) {
    if (!isMap(w) || repoName(w.repo) === undefined) throw new Error(`watch names each repo as { repo: owner/name, … }, for example ${REPO_EXAMPLE}`);
    const extra = Object.keys(w).filter((k) => !WATCH_FIELDS.includes(k));
    if (extra.length) throw new Error(`watch takes ${WATCH_FIELDS.join(", ")}, not ${extra.join(", ")} `);
    const name = repoName(w.repo)!.toLowerCase();
    // A field left out keeps the repo's value, or the default for a repo not watched yet.
    const at = repos.findIndex((e) => String(e.repo).toLowerCase() === name);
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
  const next = { ...doc, repos };
  const bad = readConfig(next).errors;
  if (bad.length) throw new Error(`that wouldn't work: ${bad.join("; ")}`);
  const same = JSON.stringify(next) === JSON.stringify(doc);
  const names = [...watch.flatMap((w) => (isMap(w) ? [`watch ${String(w.repo)}`] : [])), ...unwatch.map((r) => `unwatch ${String(r)}`)];
  // An agent's call runs in its attempt; the owner's page has none.
  if (ctx.call.ref) {
    // Watching or unwatching a repo changes what gates its merges: only a request from the owner may, whatever the agent is told.
    if (ctx.call.ref.authority !== "owner") throw new Error("only the owner's request changes which repos code review watches");
    const saved = await ctx.host("settings.save", { changes: [{ key: "code_review", value: next, base: rev }] });
    return { saved, changes: names };
  }
  return { changes: same ? ["no changes"] : names, _aidenhq: { settings_change: same ? [] : [{ kind: "setting", key: "code_review", value: next, base: rev }] } };
}
