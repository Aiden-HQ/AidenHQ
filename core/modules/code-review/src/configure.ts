// Watching and unwatching repos, and tuning one: the one change to `settings.code_review`. The owner's page only proposes it
// (the Board's Save bar applies it); an agent's call saves through the kernel's `settings.save`, which holds it to the
// setting's writers.
import type { HostApi } from "@aidenhq/core-sdk";
import { readConfig } from "./config.ts";
import { SLUG } from "./findings.ts";
import { readSettingRow } from "./settings.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const WATCH_FIELDS = ["repo", "preset", "repo_class", "drafts", "forks"];

export async function configure(input: unknown, ctx: HostApi) {
  const watch = isMap(input) && Array.isArray(input.watch) ? input.watch : [];
  const unwatch = isMap(input) && Array.isArray(input.unwatch) ? input.unwatch : [];
  if (!watch.length && !unwatch.length) throw new Error("say what to change: { watch: [{ repo, preset?, repo_class?, drafts?, forks? }], unwatch: [repo] }");
  const { value, rev } = await readSettingRow(ctx, "code_review");
  const doc = isMap(value) ? value : {};
  let repos = (Array.isArray(doc.repos) ? doc.repos : []).filter(isMap);
  for (const r of unwatch) {
    const name = typeof r === "string" ? r.toLowerCase() : "";
    if (!SLUG.test(name)) throw new Error("unwatch names repos as owner/name");
    repos = repos.filter((e) => String(e.repo).toLowerCase() !== name);
  }
  for (const w of watch) {
    if (!isMap(w) || typeof w.repo !== "string" || !SLUG.test(w.repo)) throw new Error("watch names each repo as { repo: owner/name, … }");
    const extra = Object.keys(w).filter((k) => !WATCH_FIELDS.includes(k));
    if (extra.length) throw new Error(`watch takes ${WATCH_FIELDS.join(", ")}, not ${extra.join(", ")} (rules and by_tier are changed in the setting itself)`);
    const name = w.repo.toLowerCase();
    // A field left out keeps the repo's value, or the default for a repo not watched yet.
    const at = repos.findIndex((e) => String(e.repo).toLowerCase() === name);
    const next = { ...(at >= 0 ? repos[at] : {}), ...w, repo: name };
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
