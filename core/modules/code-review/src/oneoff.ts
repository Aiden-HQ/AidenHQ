// A one-off review of a pull request link (`code_review_run`), ported from the legacy engine's `oneoff`: any open or merged PR the
// sign-in can read, by each combo asked (default the head's opening reviewers where its repo is watched and the head classified,
// else one cheap review). Each run is the `code-review` check, posted to the PR like any review and never gating. The asker's task
// hears one summary once every run of its ask has settled.
import { randomBytes } from "node:crypto";
import { text, type HostApi } from "@aidenhq/core-sdk";
import { combos, label, PRESETS, readConfig, tierOf, type Combo } from "./config.ts";
import { readSetting } from "./settings.ts";
import { startQueued } from "./runs.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const PR_URL = /^https:\/\/github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/pull\/(\d{1,9})\/?(?:[?#].*)?$/;
// What a one-off runs where the head's tier names no opening reviewer: one cheap review, as advice.
const ADVICE: Combo[] = PRESETS.standard.trivial.on_open.map((c) => ({ ...c, mandatory: false }));

export type Comment = { position: string; kind: "comment"; task: string; body: string };

/** The PR as GitHub has it now: its head, base branch and whether a review can still be posted (open, or merged for a backtest). */
async function livePr(ctx: HostApi, repo: string, number: number): Promise<{ head: string; base_ref: string; open: boolean; merged: boolean }> {
  const r = await ctx.tools.call("github", "github_issue_read", { repo, number });
  const v = isMap(r) && r.kind === "ok" ? r.result : undefined;
  const pr = isMap(v) && isMap(v.pull_request) ? v.pull_request : undefined;
  if (!isMap(v) || !pr) throw new Error(`that PR can't be read: ${JSON.stringify(r).slice(0, 200)}`);
  const head = text(pr.head_sha);
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("that PR's head commit can't be read");
  return { head, base_ref: text(pr.base), open: v.state === "open", merged: pr.merged === true };
}

/** An agent's combo is one the presets or a watched repo already run, or a model role: any other model is the owner's to choose. */
function agentMayRun(list: Combo[], watched: Combo[]): void {
  const known = [...Object.values(PRESETS).flatMap((p) => Object.values(p).flatMap((t) => [...t.on_open, ...t.on_push])), ...watched];
  for (const c of list) {
    if (c.model.startsWith("role:") || known.some((k) => k.engine === c.engine && k.model === c.model)) continue;
    throw new Error(`${c.engine} with ${c.model} is the owner's to choose: ask for a model a preset or a watched repo already runs (${[...new Set(known.map((k) => k.model))].join(", ")}), or a role such as role:checker`);
  }
}

export async function oneoff(input: unknown, ctx: HostApi) {
  const a = isMap(input) ? input : {};
  const m = PR_URL.exec(text(a.pr_url).trim());
  if (!m) throw new Error("pr_url is a GitHub pull request link (https://github.com/owner/repo/pull/123)");
  const repo = (m[1] ?? "").toLowerCase(), number = Number(m[2]);
  if (a.focus !== undefined && (typeof a.focus !== "string" || a.focus.length > 300)) throw new Error("focus is a short text (at most 300 characters)");
  const focus = typeof a.focus === "string" ? a.focus.trim() : "";
  const asked = a.combos === undefined ? undefined : combos(a.combos, "combos");
  if (asked && "error" in asked) throw new Error(asked.error);
  if (asked && !asked.length) throw new Error("combos names at least one { engine, model, effort }");
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  if (asked && ctx.call.ref) agentMayRun(asked, cfg.repos.flatMap((r) => Object.values(r.tiers).flatMap((t) => [...t.on_open, ...t.on_push])));
  const pr = await livePr(ctx, repo, number);
  if (!pr.open && !pr.merged) throw new Error("that PR was closed without merging");
  const entry = cfg.repos.find((r) => r.repo === repo);
  const asker = ctx.call.ref?.task ?? null;
  const out = await ctx.db.tx(async (tx) => {
    // A PR code review never saw gets its row, so the review knows its base; a watched PR's row stays the feed's.
    await tx.query("insert into prs (repo, number, head, base_ref, open, merged) values ($1, $2, $3, $4, $5, $6) on conflict (repo, number) do nothing", [repo, number, pr.head, pr.base_ref, pr.open, pr.merged]);
    const row = (await tx.query("select tier, tier_head, tier_config from prs where repo = $1 and number = $2", [repo, number])).rows[0];
    const tier = entry && row?.tier_head === pr.head && row.tier_config === entry.hash ? tierOf(entry, text(row.tier)) : undefined;
    const list = (asked ?? (tier?.cfg.on_open.length ? tier.cfg.on_open : ADVICE)).map((c) => ({ ...c, mandatory: false }));
    const ids: string[] = [];
    for (const c of list) {
      // The same ask (head, combo and focus) while its run is still waiting or running is that run: a second ask never pays twice.
      const same = (await tx.query("select id from runs where repo = $1 and number = $2 and head = $3 and kind = 'oneoff' and engine = $4 and model = $5 and effort = $6 and coalesce(focus, '') = $7 and status in ('queued', 'running') limit 1", [repo, number, pr.head, c.engine, c.model, c.effort, focus])).rows[0];
      const id = same ? text(same.id) : `cr-${randomBytes(8).toString("hex")}`;
      if (!same) await tx.query("insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, focus) values ($1, $2, $3, $4, 'open', 'oneoff', $5, $6, $7, false, 'queued', $8)", [id, repo, number, pr.head, c.engine, c.model, c.effort, focus || null]);
      ids.push(id);
    }
    // The same ask twice from one task (a retry, a double call) is one ask, told once.
    const had = (await tx.query("select id from asks where task is not distinct from $1 and runs = $2::jsonb and told_position is null limit 1", [asker, JSON.stringify(ids)])).rows[0];
    const ask = had ? text(had.id) : `ask-${randomBytes(8).toString("hex")}`;
    if (!had) await tx.query("insert into asks (id, task, runs) values ($1, $2, $3)", [ask, asker, JSON.stringify(ids)]);
    return { ask, ids, combos: list };
  });
  await startQueued(ctx);
  const rows = (await ctx.db.query("select id, status, why from runs where id = any($1)", [out.ids])).rows;
  // Every run already ended (none could start): this reply says so, and no summary follows.
  if (rows.every((r) => r.status === "failed" || r.status === "skipped")) await ctx.db.query("update asks set told_position = 'reply' where id = $1", [out.ask]);
  return {
    pr: `${repo}#${number}`, head: pr.head,
    runs: out.ids.map((id, i) => { const r = rows.find((x) => x.id === id); return { run: id, combo: label(out.combos[i] ?? ADVICE[0]!), status: text(r?.status), ...(r?.why ? { why: text(r.why) } : {}) }; }),
    note: asker ? "Each review posts to the pull request. One summary comes back to this task once every run has settled." : "Each review posts to the pull request.",
  };
}

const settled = (r: Record<string, unknown>) => r.status === "failed" || r.status === "skipped" || (r.status === "done" && (r.posted === "posted" || r.posted === "refused"));

/** The summary each ask owes now that its runs have all settled, as a comment on the asker's task (claimed once, by `position`). */
export async function toldAsks(ctx: HostApi, position: string | undefined): Promise<Comment[]> {
  if (!position) return [];
  const out: Comment[] = [];
  const asks = (await ctx.db.query("select id, task, runs from asks where task is not null and (told_position is null or told_position = $1)", [position])).rows;
  for (const a of asks) {
    const ids = Array.isArray(a.runs) ? a.runs.filter((x): x is string => typeof x === "string") : [];
    const runs = (await ctx.db.query("select id, repo, number, head, status, posted, why from runs where id = any($1) order by created_at", [ids])).rows;
    if (!runs.length || !runs.every(settled)) continue;
    const claim: unknown = (await ctx.db.query("update asks set told_position = coalesce(told_position, $2) where id = $1 returning told_position", [a.id, position])).rows[0]?.told_position;
    if (claim !== position) continue;
    const posted = runs.filter((r) => r.status === "done" && r.posted === "posted").length;
    const refused = runs.filter((r) => r.status === "done" && r.posted === "refused");
    const failed = runs.filter((r) => r.status === "failed");
    const skipped = runs.filter((r) => r.status === "skipped");
    const parts = [posted ? `${posted} posted` : "", refused.length ? `${refused.length} not posted (${text(refused[0]?.why).slice(0, 120)})` : "", failed.length ? `${failed.length} failed (${text(failed[0]?.why).slice(0, 120)})` : "", skipped.length ? `${skipped.length} skipped (${text(skipped[0]?.why).slice(0, 120)})` : ""].filter(Boolean);
    const first = runs[0]!;
    const fix = refused.length || failed.length ? " To fix it: run it again with code_review_run." : "";
    out.push({ position, kind: "comment", task: text(a.task), body: `**One-off review settled:** ${text(first.repo)}#${Number(first.number)} at ${text(first.head).slice(0, 7)}: ${runs.length} ${runs.length === 1 ? "run" : "runs"}, ${parts.join(", ")}.${fix}` });
  }
  return out;
}

/** A PR's review runs, newest first: what each one reviewed and came to, with its findings by severity. */
export async function runsOf(input: unknown, ctx: HostApi) {
  const repo = isMap(input) ? text(input.repo).toLowerCase() : "";
  const number = isMap(input) && typeof input.number === "number" ? input.number : undefined;
  if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) throw new Error("repo is owner/name");
  const { rows } = await ctx.db.query(
    `select r.id, r.number, r.head, r.moment, r.kind, r.engine, r.model, r.effort, r.mandatory, r.status, r.posted, r.why, r.partial, r.focus, r.created_at, r.ended_at,
       (select count(*)::int from run_findings f where f.run = r.id and f.severity = 'important') as important,
       (select count(*)::int from run_findings f where f.run = r.id and f.severity <> 'important') as other
     from runs r where r.repo = $1 and ($2::int is null or r.number = $2) and r.number > 0 order by r.created_at desc limit 30`,
    [repo, number ?? null],
  );
  return { runs: rows };
}
