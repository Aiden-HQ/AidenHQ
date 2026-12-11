// A one-off review of a pull request link (`code_review_run`), ported from the legacy engine's `oneoff`: any open or merged PR the
// sign-in can read (a merged one is a backtest: its base is the first parent of its merge commit, and the review posts to it), by each combo asked (default the head's opening reviewers where its repo is watched and the head classified,
// else one cheap review). Each run is the `code-review` check, posted to the PR like any review and never gating. The asker's task
// hears one summary once every run of its ask has settled.
import { randomBytes } from "node:crypto";
import { text, type HostApi, isMap, numberedRef, REPO_EXAMPLE, REPO_NAME, repoName } from "@aidenhq/core-sdk";
import { combos, label, entryOf, PRESETS, rowAuthorKind, tierOf, tierStamp, type Combo } from "./config.ts";
import { loadConfig } from "./settings.ts";
import { askPass } from "./delivery.ts";

// What a one-off runs where the head's tier names no opening reviewer: one cheap review, as advice.
const ADVICE: Combo[] = PRESETS.standard.trivial.on_open.map((c) => ({ ...c, mandatory: false }));

/**
 * The PR as GitHub has it now: its head, base branch and state, and for a merged PR the base it merged onto (the merge commit's
 * first parent). `pr_facts` is the by-number read over REST, so the repository's App credential serves it where the App refuses
 * github_issue_read's issue read; `pr_state` is GraphQL and so always the owner's sign-in.
 */
async function livePr(ctx: HostApi, repo: string, number: number): Promise<{ head: string; base_ref: string; open: boolean; merged: boolean; merge_parent: string | null }> {
  const r = await ctx.tools.call("github", "pr_facts", { repo, number });
  const v = isMap(r) && r.kind === "ok" ? r.result : undefined;
  if (!isMap(v)) throw new Error(`that PR can't be read: ${JSON.stringify(r).slice(0, 200)}`);
  const head = text(v.head);
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("that PR's head commit can't be read");
  const parent = text(v.merge_parent);
  return { head, base_ref: text(v.base_ref), open: v.state === "OPEN", merged: v.merged === true, merge_parent: /^[0-9a-f]{40}$/.test(parent) ? parent : null };
}

/** An agent's combo is an engine's offered model (a preset's, at any effort) or exactly a combo a watched repo runs: any other is the owner's to choose (legacy). */
function agentMayRun(list: Combo[], watched: Combo[]): void {
  const offered = Object.values(PRESETS).flatMap((p) => Object.values(p).flatMap((t) => [...t.on_open, ...t.on_push]));
  for (const c of list) {
    if (offered.some((k) => k.engine === c.engine && k.model === c.model) || watched.some((k) => k.engine === c.engine && k.model === c.model && k.effort === c.effort)) continue;
    throw new Error(`${c.engine} with ${c.model} is the owner's to choose: ask for an offered model (${[...new Set(offered.filter((k) => k.engine === c.engine).map((k) => k.model))].join(", ") || "none for this engine"}) or a combo a watched repo runs`);
  }
}

export async function oneoff(input: unknown, ctx: HostApi) {
  const a = isMap(input) ? input : {};
  const m = numberedRef(a.pr_url);
  if (!m || m.kind === "issue") throw new Error("pr_url is a GitHub pull request link (https://github.com/owner/repo/pull/123) or owner/repo#123");
  const repo = m.repo.toLowerCase(), number = m.number;
  if (a.focus !== undefined && (typeof a.focus !== "string" || a.focus.length > 300)) throw new Error("focus is a short text (at most 300 characters)");
  if (a.head !== undefined && (typeof a.head !== "string" || !/^[0-9a-f]{40}$/.test(a.head))) throw new Error("head is a full commit sha");
  const focus = typeof a.focus === "string" ? a.focus.trim() : "";
  const asked = a.combos === undefined ? undefined : combos(a.combos, "combos");
  if (asked && "error" in asked) throw new Error(asked.error);
  if (asked && !asked.length) throw new Error("combos names at least one { engine, model, effort }");
  const cfg = await loadConfig(ctx);
  if (asked && ctx.call.ref) agentMayRun(asked, cfg.repos.flatMap((r) => Object.values(r.tiers).flatMap((t) => [...t.on_open, ...t.on_push])));
  const pr = await livePr(ctx, repo, number);
  if (typeof a.head === "string" && a.head !== pr.head) throw new Error(`the pull request is at ${pr.head.slice(0, 12)}, not ${a.head.slice(0, 12)}`);
  // A review posts to an open or merged PR (the github write refuses one closed unmerged).
  if (!pr.open && !pr.merged) throw new Error("that PR was closed without merging");
  // A merged PR's branch has since moved on: its change is read against the base it merged onto, never the base branch's tip now.
  if (pr.merged && !pr.merge_parent) throw new Error("that merged PR's merge commit can't be read, so its base is unknown");
  const base = pr.merged ? (pr.merge_parent ?? "") : pr.base_ref;
  const entry = entryOf(cfg, repo);
  const asker = ctx.call.ref?.task ?? null;
  const out = await ctx.db.tx(async (tx) => {
    // A PR code review never saw gets its row, an unwatched one's kept to the live read (no feed moves it); a watched one's is
    // the feed's. Each run carries the base its own read found.
    await tx.query(
      `insert into prs (repo, number, head, base_ref, open, merged) values ($1, $2, $3, $4, $5, $6)
       on conflict (repo, number) do update set head = excluded.head, base_ref = excluded.base_ref, open = excluded.open, merged = excluded.merged where not $7::boolean`,
      [repo, number, pr.head, pr.base_ref, pr.open, pr.merged, entry !== undefined],
    );
    // Locked, so two identical asks at once find one run between them.
    const row = (await tx.query("select author, association, own, fork, tier, tier_head, tier_config from prs where repo = $1 and number = $2 for update", [repo, number])).rows[0];
    const tier = entry && row?.tier_head === pr.head && row.tier_config === tierStamp(entry, rowAuthorKind(row)) ? tierOf(entry, text(row.tier)) : undefined;
    const list = (asked ?? (tier?.cfg.on_open.length ? tier.cfg.on_open : ADVICE)).map((c) => ({ ...c, mandatory: false }));
    const ids: string[] = [];
    for (const c of list) {
      // The same ask (head, combo and focus) while its run is still waiting or running is that run: a second ask never pays twice.
      const same = (await tx.query("select id from runs where repo = $1 and number = $2 and head = $3 and kind = 'oneoff' and engine = $4 and model = $5 and effort = $6 and coalesce(focus, '') = $7 and coalesce(base_ref, '') = $8 and status in ('queued', 'running') limit 1", [repo, number, pr.head, c.engine, c.model, c.effort, focus, base])).rows[0];
      const id = same ? text(same.id) : `cr-${randomBytes(8).toString("hex")}`;
      if (!same) await tx.query("insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, focus, base_ref) values ($1, $2, $3, $4, 'open', 'oneoff', $5, $6, $7, false, 'queued', $8, $9)", [id, repo, number, pr.head, c.engine, c.model, c.effort, focus || null, base || null]);
      ids.push(id);
    }
    // The same ask twice from one task (a retry, a double call) is one ask, told once.
    const had = (await tx.query("select id from asks where task is not distinct from $1 and runs = $2::jsonb and told_position is null limit 1", [asker, JSON.stringify(ids)])).rows[0];
    const ask = had ? text(had.id) : `ask-${randomBytes(8).toString("hex")}`;
    if (!had) await tx.query("insert into asks (id, task, runs) values ($1, $2, $3)", [ask, asker, JSON.stringify(ids)]);
    return { ask, ids, combos: list };
  });
  await askPass(ctx, `oneoff:${out.ask}`);
  const rows = (await ctx.db.query("select id, status, why from runs where id = any($1)", [out.ids])).rows;
  // Every run already ended (none could start): this reply says so, and no summary follows.
  const ended = rows.every((r) => r.status === "failed" || r.status === "skipped");
  if (ended) await ctx.db.query("update asks set told_position = 'reply' where id = $1", [out.ask]);
  return {
    pr: `${repo}#${number}`, head: pr.head,
    runs: out.ids.map((id, i) => { const r = rows.find((x) => x.id === id); return { run: id, combo: label(out.combos[i] ?? ADVICE[0]!), status: text(r?.status), ...(r?.why ? { why: text(r.why) } : {}) }; }),
    note: ended ? "No review could start (each run's why says so): nothing posts, and no summary follows." : asker ? "Each review posts to the pull request. One summary comes back to this task once every run has settled." : "Each review posts to the pull request.",
  };
}

/**
 * Review runs, newest first: what each one reviewed and came to, with its findings by severity and (for a PR's run) the PR's own facts. `repo` is one repo or,
 * left out, every repo; `number` one PR, 0 the whole-repo reviews (audits), none the PRs'; `days` how far back (default all) and `limit` how many (30, at most 500).
 */
export async function runsOf(input: unknown, ctx: HostApi) {
  // `repo` may be one pull request's address: then it names the PR (a `number` that disagrees is refused).
  const at = isMap(input) ? numberedRef(input.repo) : undefined;
  const given = isMap(input) && typeof input.number === "number" ? input.number : undefined;
  if (at && given !== undefined && given !== at.number) throw new Error(`repo names #${at.number} but number is ${given}: give one`);
  const repo = at ? at.repo.toLowerCase() : isMap(input) && input.repo !== undefined ? (repoName(input.repo)?.toLowerCase() ?? text(input.repo)) : "";
  const number = given ?? at?.number;
  const days = isMap(input) && typeof input.days === "number" && input.days > 0 ? Math.min(400, Math.floor(input.days)) : null;
  const limit = isMap(input) && typeof input.limit === "number" && input.limit > 0 ? Math.min(500, Math.floor(input.limit)) : 30;
  if (repo && !REPO_NAME.test(repo)) throw new Error(`repo is a GitHub repository, for example ${REPO_EXAMPLE}`);
  const { rows } = await ctx.db.query(
    `select r.id, r.repo, r.number, r.head, r.moment, r.kind, r.engine, r.model, r.effort, r.mandatory, r.status, r.posted, r.why, r.partial, r.focus, r.audit, r.created_at, r.ended_at,
       (r.review->>'cost_usd')::float8 as cost_usd, p.author, p.open as pr_open, p.merged as pr_merged, p.tier, split_part(coalesce(p.intent, ''), E'\n', 1) as title,
       (select count(*)::int from run_findings f where f.run = r.id and f.severity = 'important') as important,
       (select count(*)::int from run_findings f where f.run = r.id and f.severity <> 'important') as other
     from runs r left join prs p on p.repo = r.repo and p.number = r.number
     where ($1 = '' or r.repo = $1) and (($2::int is null and r.number > 0) or r.number = $2) and ($3::int is null or r.created_at > now() - make_interval(days => $3)) order by r.created_at desc limit $4`,
    [repo, number ?? null, days, limit],
  );
  // The list shows a reason's head; the run's detail keeps it whole.
  return { runs: rows.map((r) => ({ ...r, why: typeof r.why === "string" ? r.why.slice(0, 500) : r.why, title: text(r.title).slice(0, 200) })) };
}
