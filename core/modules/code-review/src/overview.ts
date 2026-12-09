// What the board's page shows: each watched repo, and its open pull requests with the gate's verdict and the findings still open.
import { isMap, type HostApi } from "@aidenhq/core-sdk";
import { DEFAULT_MODEL, ENGINES, PRESETS, entryOf, type Entry } from "./config.ts";
import { DEFAULT_RULES } from "../recipe/tiers.ts";
import { verdict } from "./rubric.ts";
import { loadConfig, readSetting } from "./settings.ts";
import { announce } from "./status.ts";
import { factsFor } from "./state.ts";
import { label } from "./config.ts";
import { waitsOn } from "./rubric.ts";

const PRS_PER_REPO = 30;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The models the presets run, for a reviewer's picker (any model id is still accepted). */
const MODELS = [...new Set([DEFAULT_MODEL, ...Object.values(PRESETS).flatMap((p) => Object.values(p).flatMap((t) => [...t.on_open, ...t.on_push].map((c) => c.model)))])];

export async function overview(_input: unknown, ctx: HostApi) {
  const cfg = await loadConfig(ctx);
  // The setting as saved (a repo's own fields only): the sheet shows which fields differ from the defaults.
  const saved = await readSetting(ctx, "code_review");
  const own = (isMap(saved) && Array.isArray(saved.repos) ? saved.repos : []).filter(isMap);
  const owed: { repo: string; number: number; head: string; change: string }[] = [];
  const out = await ctx.db.tx(async (tx) => {
    const repos = [];
    // The fleet org's repos with PRs tracked are watched by default, as the subscriber reviews them.
    const fleet = cfg.fleet ? (await tx.query("select distinct repo from prs where repo like $1 and open order by repo", [`${cfg.fleet}/%`])).rows.flatMap((r) => entryOf(cfg, text(r.repo)) ?? []) : [];
    const watched: Entry[] = [...cfg.repos, ...fleet.filter((f) => !cfg.repos.some((e) => e.repo === f.repo))];
    for (const e of watched) {
      const total = Number((await tx.query("select count(*)::int as n from prs where repo = $1 and open", [e.repo])).rows[0]?.n);
      const { rows } = await tx.query("select number, head, author, draft, fork, tier, tier_why, split_part(coalesce(intent, ''), E'\n', 1) as title from prs where repo = $1 and open order by number desc limit $2", [e.repo, PRS_PER_REPO]);
      const prs = [];
      // A fork's PR under `forks: manual` waits for someone to ask: no required run on its head yet (a one-off, a failed or a refused one doesn't count; Review fork PR asks those again).
      const unasked = new Set((await tx.query("select p.number from prs p where p.repo = $1 and p.open and p.fork and not exists (select 1 from runs r where r.repo = p.repo and r.number = p.number and r.head = p.head and r.kind <> 'oneoff' and r.status not in ('skipped', 'failed') and r.posted is distinct from 'refused')", [e.repo])).rows.map((r) => Number(r.number)));
      for (const r of rows) {
        const at = { repo: e.repo, number: Number(r.number) };
        const facts = await factsFor(tx, e, at, text(r.head));
        const v = verdict(facts);
        const missing = facts.tier && facts.seen === facts.head ? waitsOn(facts.tier.cfg, facts.rounds, facts.runs, facts.head).missing : [];
        if (missing.length && ctx.call.bound) owed.push({ ...at, head: facts.head, change: `owed:${missing.map(label).join(",")}` });
        const open = (await tx.query("select id, severity, path, line, title from findings where repo = $1 and number = $2 and outcome is null order by (severity = 'important') desc, id", [e.repo, at.number])).rows;
        prs.push({ number: at.number, head: text(r.head), title: text(r.title).slice(0, 200), awaits_fork: e.forks === "manual" && unasked.has(at.number), author: text(r.author), draft: r.draft === true, fork: r.fork === true, tier: text(r.tier) || null, why: text(r.tier_why), verdict: v.verdict, blocked: v.open_important > 0, requires_review: v.requires_review, reasons: v.reasons.map((x) => x.text), findings: open });
      }
      repos.push({ repo: e.repo, fleet: Boolean(cfg.fleet) && e.repo.startsWith(`${cfg.fleet}/`), listed: cfg.repos.some((x) => x.repo === e.repo), preset: e.preset, repo_class: e.repo_class, drafts: e.drafts, forks: e.forks, rules: e.rules, tiers: e.tiers, ignore: e.ignore, max_nits: e.max_nits, setting: own.find((x) => text(x.repo).toLowerCase() === e.repo) ?? null, total, prs });
    }
    // The week: PRs reviewed, findings reported and spend, over the runs that ended in the last seven days (a carried or repo review is no PR review).
    const week = (await tx.query(
      `select count(distinct r.repo || '#' || r.number)::int as reviewed, coalesce(sum((r.review->>'cost_usd')::float8), 0) as usd,
         (select count(*)::int from run_findings f join runs x on x.id = f.run where x.status = 'done' and x.number > 0 and x.kind <> 'carried' and x.ended_at > now() - interval '7 days') as findings
       from runs r where r.status = 'done' and r.number > 0 and r.kind <> 'carried' and r.ended_at > now() - interval '7 days'`)).rows[0];
    // What each reviewer has cost per review so far, by moment: the editor says what a change to the reviewers adds.
    const costs = (await tx.query("select engine, model, effort, moment, count(*)::int as n, avg((review->>'cost_usd')::float8) as usd from runs where status = 'done' and number > 0 and kind <> 'carried' and review->>'cost_usd' is not null group by engine, model, effort, moment")).rows.map((c) => ({ engine: text(c.engine), model: text(c.model), effort: text(c.effort), moment: text(c.moment), n: Number(c.n), usd: Number(c.usd) }));
    const day = Number((await tx.query("select coalesce(sum((review->>'cost_usd')::float8), 0) as usd from runs where status = 'done' and ended_at > now() - interval '1 day'")).rows[0]?.usd);
    return { repos, errors: cfg.errors, presets: PRESETS, default_rules: DEFAULT_RULES, engines: Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.efforts])), models: MODELS, week: { reviewed: Number(week?.reviewed), findings: Number(week?.findings), usd: Number(week?.usd) }, day_usd: day, costs };
  });
  // A head owed an opening review nobody queued (a combo added since) is announced, so the module queues it: the page is where the owner sees the change land.
  for (const o of owed) await announce(ctx, o, o.change);
  return out;
}
