// What the board's page shows: each watched repo, and its open pull requests with the gate's verdict and the findings still open.
import type { HostApi } from "@aidenhq/core-sdk";
import { readConfig } from "./config.ts";
import { verdict } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { factsFor } from "./state.ts";

const PRS_PER_REPO = 30;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export async function overview(_input: unknown, ctx: HostApi) {
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => {
    const repos = [];
    for (const e of cfg.repos) {
      const total = Number((await tx.query("select count(*)::int as n from prs where repo = $1 and open", [e.repo])).rows[0]?.n);
      const { rows } = await tx.query("select number, head, author, draft, fork, tier, tier_why from prs where repo = $1 and open order by number desc limit $2", [e.repo, PRS_PER_REPO]);
      const prs = [];
      for (const r of rows) {
        const at = { repo: e.repo, number: Number(r.number) };
        const v = verdict(await factsFor(tx, e, at, text(r.head)));
        const open = (await tx.query("select id, severity, path, line, title from findings where repo = $1 and number = $2 and outcome is null order by (severity = 'important') desc, id", [e.repo, at.number])).rows;
        prs.push({ number: at.number, head: text(r.head), author: text(r.author), draft: r.draft === true, fork: r.fork === true, tier: text(r.tier) || null, why: text(r.tier_why), verdict: v.verdict, blocked: v.open_important > 0, requires_review: v.requires_review, reasons: v.reasons.map((x) => x.text), findings: open });
      }
      repos.push({ repo: e.repo, preset: e.preset, repo_class: e.repo_class, drafts: e.drafts, forks: e.forks, total, prs });
    }
    return { repos, errors: cfg.errors };
  });
}
