// What the board's page shows: each watched repo, and its open pull requests with the gate's verdict and the findings still open.
import type { HostApi } from "@aidenhq/core-sdk";
import { entryOf, type Entry } from "./config.ts";
import { verdict } from "./rubric.ts";
import { loadConfig } from "./settings.ts";
import { announce } from "./status.ts";
import { factsFor } from "./state.ts";
import { label } from "./config.ts";
import { waitsOn } from "./rubric.ts";

const PRS_PER_REPO = 30;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export async function overview(_input: unknown, ctx: HostApi) {
  const cfg = await loadConfig(ctx);
  const owed: { repo: string; number: number; head: string; change: string }[] = [];
  const out = await ctx.db.tx(async (tx) => {
    const repos = [];
    // The fleet org's repos with PRs tracked are watched by default, as the subscriber reviews them.
    const fleet = cfg.fleet ? (await tx.query("select distinct repo from prs where repo like $1 and open order by repo", [`${cfg.fleet}/%`])).rows.flatMap((r) => entryOf(cfg, text(r.repo)) ?? []) : [];
    const watched: Entry[] = [...cfg.repos, ...fleet.filter((f) => !cfg.repos.some((e) => e.repo === f.repo))];
    for (const e of watched) {
      const total = Number((await tx.query("select count(*)::int as n from prs where repo = $1 and open", [e.repo])).rows[0]?.n);
      const { rows } = await tx.query("select number, head, author, draft, fork, tier, tier_why from prs where repo = $1 and open order by number desc limit $2", [e.repo, PRS_PER_REPO]);
      const prs = [];
      for (const r of rows) {
        const at = { repo: e.repo, number: Number(r.number) };
        const facts = await factsFor(tx, e, at, text(r.head));
        const v = verdict(facts);
        const missing = facts.tier && facts.seen === facts.head ? waitsOn(facts.tier.cfg, facts.rounds, facts.runs, facts.head).missing : [];
        if (missing.length && ctx.call.bound) owed.push({ ...at, head: facts.head, change: `owed:${missing.map(label).join(",")}` });
        const open = (await tx.query("select id, severity, path, line, title from findings where repo = $1 and number = $2 and outcome is null order by (severity = 'important') desc, id", [e.repo, at.number])).rows;
        prs.push({ number: at.number, head: text(r.head), author: text(r.author), draft: r.draft === true, fork: r.fork === true, tier: text(r.tier) || null, why: text(r.tier_why), verdict: v.verdict, blocked: v.open_important > 0, requires_review: v.requires_review, reasons: v.reasons.map((x) => x.text), findings: open });
      }
      repos.push({ repo: e.repo, fleet: Boolean(cfg.fleet) && e.repo.startsWith(`${cfg.fleet}/`), listed: cfg.repos.some((x) => x.repo === e.repo), preset: e.preset, repo_class: e.repo_class, drafts: e.drafts, forks: e.forks, total, prs });
    }
    return { repos, errors: cfg.errors };
  });
  // A head owed an opening review nobody queued (a combo added since) is announced, so the module queues it: the page is where the owner sees the change land.
  for (const o of owed) await announce(ctx, o, o.change);
  return out;
}
