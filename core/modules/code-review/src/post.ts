// A recorded review as one GitHub review post, rendered in code from the run's own stored findings: nothing an agent says
// reaches the post. The findings came from a model that read untrusted pull request text, so every string goes through
// `plain`, and only this file writes the markers (run, finding, counts) that other code reads back. The github tool's own
// args step scrubs credentials and instance details and appends the signature.
import { createHash } from "node:crypto";
import { isMap, readTool, text, type HostApi, isPassCut, passRead, passRoom } from "@aidenhq/core-sdk";
import { liveFacts } from "./classify.ts";
import { fence, plain } from "./comment-text.ts";
import { backoffSecs, POST_CONFIRM, POST_CONFIRM_MS } from "./coverage.ts";
import { storeTail } from "./delivery.ts";
import { cover, markDue, type Tx } from "./state.ts";
import type { CallEffect } from "./status.ts";
import { hasLocation, whereOf } from "../recipe/findings.ts";

const ICON = { important: "\u{1F534}", nit: "\u{1F7E1}", pre_existing: "\u{1F7E3}" } as const;
// The github tool takes at most 50 line comments.
const COMMENTS_MAX = 50;
// The tool refuses a body over 60,000 characters.
const BODY_MAX = 59_000;

type Sev = keyof typeof ICON;
/** A stored finding; `place` is where the review run read it can sit on the PR (`line`, `file`), none for the body alone. */
export type Stored = { id: string; severity: Sev; path: string; line: number; title: string; why: string; evidence: string; place?: "line" | "file" | undefined };
type PostArgs = { repo: string; number: number; commit_id: string; event: "comment"; body: string; comments?: { finding: string; path: string; line?: number; body: string }[] };

const code = (s: string) => `\`${s.replace(/[`\r\n]/g, "")}\``;

/** What a reader sees under a finding: its failure scenario alone when the model gave one (a plain account of what goes wrong), else its reasoning. */
export function whyOf(why: string): string {
  const s = /^\W*failure scenario\W*:\**[ \t]*(.+)$/im.exec(why)?.[1]?.trim();
  return s && /\p{L}{2,}/u.test(s) ? `Failure scenario: ${s}` : why;
}

const block = (f: Stored) => {
  const evidence = f.evidence.slice(0, 500);
  return `<details><summary>${ICON.important} ${plain(f.title, 160)} ${code(whereOf(f))}</summary>\n\n${plain(whyOf(f.why), 800)}${evidence ? `\n\n${fence(plain(evidence, 500))}` : ""}\n\nAnswer in a PR comment: ${code(`fixed: ${f.id} what changed`)} (or \`disputed\`, \`by design\`, \`won't fix\` with the reason)\n\n</details>`;
};

function comment(f: Stored, run: string): string {
  const evidence = f.evidence.slice(0, 500);
  return [
    `<!-- aidenhq-review-run: ${run} -->`,
    `<!-- aidenhq-finding: ${f.id} -->`,
    `${ICON[f.severity]} **Important:** ${plain(f.title, 200)}${f.place === "file" && hasLocation(f) ? ` ${code(whereOf(f))}` : ""}`,
    "",
    `<details><summary>Why flagged</summary>\n\n${plain(whyOf(f.why), 800)}${evidence ? `\n\n${fence(plain(evidence, 500))}` : ""}\n\n</details>`,
    "",
    `Reply here to answer: ${code("fixed: what changed")} (or \`disputed\`, \`by design\`, \`won't fix\` with the reason).`,
  ].join("\n");
}

const TIER = { skip: ["\u26AA", "Skip"], trivial: ["\u{1F7E2}", "Trivial"], standard: ["\u{1F535}", "Standard"], sensitive: ["\u{1F7E0}", "Sensitive"] } as const;
const COMMANDS = "`aiden review` (or `aiden recheck`) reviews again · `aiden why <question>` asks about a review, in its thread · `fixed: <id> what changed` answers a finding";

/** The model's name as people say it: the part after the slash, `gpt-6.2-sol` as "GPT 6.2 Sol". */
export function modelName(model: string): string {
  const words = (model.split("/").pop() ?? model).replace(/^~/, "").split(/[-_]/).filter((w) => w && !/^(claude|latest)$/i.test(w));
  const name = words.map((w) => (/^gpt$/i.test(w) ? "GPT" : /^deepseek$/i.test(w) ? "DeepSeek" : w[0]!.toUpperCase() + w.slice(1))).join(" ");
  return plain(name || model, 80);
}

/** Where a line comment sits in the pull request's Files tab: GitHub's own anchor (the path's SHA-256, then the new-side line), so a table row can link its finding before the comment exists. */
const diffLink = (repo: string, number: number, f: Stored) => `https://github.com/${repo}/pull/${number}/files#diff-${createHash("sha256").update(f.path).digest("hex")}${f.place === "line" && hasLocation(f) ? `R${f.line}` : ""}`;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

const tierOf = (v: string) => (v === "skip" || v === "trivial" || v === "standard" || v === "sensitive" ? v : undefined);
export type Review = { repo: string; number: number; head: string; run: string; partial: string | null; gated: boolean; model?: string; effort?: string; tier?: keyof typeof TIER | null; tierWhy?: string; first?: boolean; since?: string | null };

/** The review's one post: the important findings as a table (each with a comment on the diff links it: on its line, or on its file for a line the diff doesn't show), the ones in no file the PR changes also explained below, and the smaller notes counted (they stay on the board). */
export function render(r: Review, findings: Stored[]): PostArgs {
  const important = findings.filter((f) => f.severity === "important");
  const placed = important.filter((f) => hasLocation(f) && f.path.length <= 500 && f.place).slice(0, COMMENTS_MAX);
  const ids = new Set(placed.map((f) => f.id));
  const loose = important.filter((f) => !ids.has(f.id));
  const smaller = findings.length - important.length;
  const counts = { important: important.length, nit: findings.filter((f) => f.severity === "nit").length, pre_existing: findings.filter((f) => f.severity === "pre_existing").length };
  const headline = important.length ? `${ICON.important} ${important.length} important` : r.partial ? "⚠️ Incomplete review" : "✅ No important findings";
  const blocks = !r.gated ? "" : important.length ? " · **blocks the merge** until each important one is fixed or answered" : " · doesn't block the merge";
  const row = (f: Stored) => {
    const t = cell(plain(f.title, 160));
    return `| ${ICON.important} | ${ids.has(f.id) ? `[${t}](${diffLink(r.repo, r.number, f)})` : t} | ${code(whereOf(f, true))} |`;
  };
  const risk = r.tier ? `Risk: ${TIER[r.tier][0]} **${TIER[r.tier][1]}**${r.tierWhy ? ` · ${plain(r.tierWhy.replace(/[`\r\n]/g, " "), 300).replace(/[\\*_~]/g, "\\$&")}` : ""}` : "";
  const top = [
    `<!-- aidenhq-review: ${JSON.stringify(counts)} -->`,
    `<!-- aidenhq-review-run: ${r.run} -->`,
    `### Aiden review${r.model ? ` · ${modelName(r.model)}${r.effort ? ` (${plain(r.effort, 20)})` : ""}` : ""}`,
    ...(risk ? ["", risk] : []),
    "",
    `${headline}${blocks}`,
    ...(smaller ? ["", `${smaller} smaller ${smaller === 1 ? "note" : "notes"} on the board's Reviews page, not posted here.`] : []),
    ...(r.partial ? ["", `> **Partial review:** ${plain(r.partial, 300)}. Comment \`aiden review\` to review it again.`] : []),
    ...(important.length ? ["", ["| | Finding | Where |", "|---|---|---|", ...important.map(row)].join("\n")] : []),
  ];
  const bottom = [
    ...(r.first ? ["", `<details><summary>Commands</summary>\n\n${COMMANDS}\n\n</details>`] : []),
    "",
    `<sub>${code(r.head.slice(0, 7))} · ${r.since ? `changes since ${code(r.since.slice(0, 7))}` : "whole PR"}</sub>`,
  ];
  const compactOf = (items: Stored[], titleMax: number) => `${items.length} more: ${items.map((f) => titleMax < 0 ? code(f.id) : `${plain(f.title, titleMax)} ${code(whereOf(f))} ${code(f.id)}`).join(" · ")}`;
  const overflowOf = (items: Stored[]) => (items.length ? ["", compactOf(items, 100)] : []);
  const details: string[] = [], compact: Stored[] = [];
  for (let i = 0; i < loose.length; i++) {
    const part = ["", block(loose[i]!)];
    // Reserve room for the compact entries of every finding not yet detailed, and the footer, before admitting a detail block.
    const withDetail = [...top, ...details, ...part, ...overflowOf([...compact, ...loose.slice(i + 1)]), ...bottom].join("\n");
    if (withDetail.length <= BODY_MAX) details.push(...part); else compact.push(loose[i]!);
  }
  let body = [...top, ...details, ...overflowOf(compact), ...bottom].join("\n");
  if (body.length > BODY_MAX && compact.length) {
    const head = [...top, ...details].join("\n"), foot = bottom.join("\n");
    // Compact entries keep every answer id; only their titles and paths give way to the footer and the body limit.
    for (const titleMax of [40, 0, -1]) {
      body = [head, "", compactOf(compact, titleMax), foot].join("\n");
      if (body.length <= BODY_MAX) break;
    }
  }
  body = body.slice(0, BODY_MAX);
  return { repo: r.repo, number: r.number, commit_id: r.head, event: "comment", body, ...(placed.length ? { comments: placed.map((f) => ({ finding: f.id, path: f.path, ...(f.place === "line" ? { line: f.line } : {}), body: comment(f, r.run) })) } : {}) };
}

const stored = (x: Record<string, unknown>): Stored => {
  const path = text(x.path), line = Number(x.line);
  return { id: text(x.id), severity: x.severity === "nit" || x.severity === "pre_existing" ? x.severity : "important", path, line: hasLocation({ path, line }) ? line : 0, title: text(x.title), why: text(x.why), evidence: text(x.evidence), place: x.place === "line" || x.place === "file" ? x.place : undefined };
};

/** The posts a finished PR review owes, read from the run's own rows (none for an audit or an unknown run): the review with its body, then each placed finding as its own line or file comment, so one GitHub can't place refuses that comment alone (see `unplacedOf`). */
async function postOf(ctx: HostApi, run: string, position: string, tries: number, tx: { query: HostApi["db"]["query"] }): Promise<CallEffect[]> {
  const got = await (async () => ({
    r: (await tx.query("select repo, number, head, case when kind <> 'oneoff' then nullif(base_ref, '') end as base, partial, mandatory, model, effort, review->>'incremental_from' as since, review->>'full' as full, (select tier from prs where prs.repo = runs.repo and prs.number = runs.number and tier_head = runs.head) as tier, (select tier_why from prs where prs.repo = runs.repo and prs.number = runs.number and tier_head = runs.head) as tier_why, not exists (select 1 from runs o where o.repo = runs.repo and o.number = runs.number and o.id <> runs.id and (o.posted = 'posted' or (o.status in ('queued', 'running', 'done') and o.id < runs.id))) as first from runs where id = $1", [run])).rows[0],
    rows: (await tx.query("select id, severity, path, line, title, why, evidence, place from run_findings where run = $1 order by id", [run])).rows,
  }))();
  const { r, rows } = got;
  if (!r || Number(r.number) < 1) return [];
  const repo = text(r.repo), number = Number(r.number), head = text(r.head);
  const findings = rows.map(stored);
  const tier = tierOf(text(r.tier));
  const since = r.full === "true" ? "" : text(r.since);
  const { comments = [], ...review } = render({ repo, number, head, run, partial: typeof r.partial === "string" ? r.partial : null, gated: r.mandatory === true, model: text(r.model), effort: text(r.effort), tier: tier ?? null, tierWhy: text(r.tier_why), first: r.first === true, since: since || null }, findings);
  const post = (tool: CallEffect["tool"], ref: string, args: Record<string, unknown>): CallEffect => ({ position, kind: "call", connection: "github", tool, ref, args });
  return [
    // The base branch it reviewed against, for GitHub's write to refuse once the PR is retargeted.
    post("github_pr_review", `${run}@${tries}`, typeof r.base === "string" ? { ...review, base: r.base } : review),
    ...comments.map((c) => post("github_pr_line_comment", `${run}${LINE}${c.finding}`, { repo, number, commit_id: head, path: c.path, ...(c.line ? { line: c.line } : {}), body: c.body })),
  ];
}

/** The ref of a line comment's call: the run, then the finding it carries. */
export const LINE = ":line:";

/** A finding whose line comment GitHub refused, as a follow-up comment on the PR (the review's body is already posted): the same collapsed block the body holds for a finding off the diff. */
export async function unplacedOf(ctx: HostApi, run: string, finding: string, position: string): Promise<CallEffect | undefined> {
  const got = await ctx.db.tx(async (tx) => ({
    r: (await tx.query("select repo, number from runs where id = $1", [run])).rows[0],
    f: (await tx.query("select id, severity, path, line, title, why, evidence from run_findings where run = $1 and id = $2", [run, finding])).rows[0],
  }));
  if (!got.r || !got.f || Number(got.r.number) < 1) return undefined;
  const body = ["### Aiden review", "", "A line comment could not be placed on the diff:", "", block(stored(got.f))].join("\n");
  return { position, kind: "call", connection: "github", tool: "github_issue_comment", ref: `${run}:late:${finding}`, args: { repo: text(got.r.repo), number: Number(got.r.number), body } };
}

/**
 * The post step: every finished PR review whose post is owed is sent (claimed at this position with its send count, so the
 * outcome is fenced to this send), and every send left unsettled past its bound, or answered `unknown`, is decided by the
 * markers on the PR (`pr_review_runs`): there at the run's head, posted; absent, sent again (only what is missing). A review
 * of a head the PR has moved past is never sent (GitHub takes a review only at the current head): the cached row refuses it,
 * and a live head the feed has not caught up with settles it skipped before GitHub is asked.
 * A marker read that fails is tried again in five minutes, the gate still waiting. A PR closed unmerged has nothing to post
 * to: what was never sent is settled skipped, and a sent post is skipped too once its markers show it did not land.
 */
export async function postOwed(ctx: HostApi, position: string, room: () => boolean, budget: number): Promise<CallEffect[]> {
  const out: CallEffect[] = [];
  // The only automatic retry of a refused post, whatever its kind (mandatory, advisory or one-off), as often as it is refused:
  // sent again after the backoff `retryAfterMs` names, the run's own review with no new model run. Its PR is marked due, so its
  // status stops saying the post failed. A review at a head the PR has left is never sent again (GitHub takes a review only at
  // the current head).
  await ctx.db.query(
    `with reset as (update runs set posted = 'pending', why = null, post_position = null
     where status = 'done' and posted = 'refused' and receipt is not null
       and (kind = 'oneoff' or head = (select p.head from prs p where p.repo = runs.repo and p.number = runs.number))
       and not exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open and not p.merged)
       and coalesce(post_claimed_at, ended_at, created_at) + case when post_tries < 1 then interval '0'
         else make_interval(secs => ${backoffSecs("post_tries - 1")}) end <= now()
     returning repo, number)
     insert into due (repo, number) select distinct r.repo, r.number from reset r join prs p on p.repo = r.repo and p.number = r.number
     on conflict (repo, number) do update set ready_at = least(due.ready_at, now())`,
  );
  const rows = (await ctx.db.query(
    `select r.id, r.repo, r.number, r.head, r.kind, r.engine, r.post_tries, (r.post_tries > 0 or r.post_position is not null) as sent, r.post_position is not null as claimed, p.head as current, p.open as open, p.merged as merged,
       case when r.kind <> 'oneoff' then nullif(r.base_ref, '') end as reviewed_base, nullif(p.base_ref, '') as current_base from runs r left join prs p on p.repo = r.repo and p.number = r.number
     where r.status = 'done' and r.posted = 'pending' and r.receipt is not null and (r.post_position is null or r.post_claimed_at < now() - interval '${POST_CONFIRM}')
     order by r.ended_at limit 50`,
  )).rows;
  const marks = new Map<string, { reviews: Set<string>; comments: Set<string> } | Error>();
  for (const r of rows) {
    if (!room()) break;
    const run = { id: text(r.id), repo: text(r.repo), number: Number(r.number), head: text(r.head) };
    // A PR closed unmerged keeps its head, so a moved head is not the only way an owed post has nowhere to go.
    const closed = r.open === false && r.merged === false;
    const skipClosed = async (tx: Tx) => {
      // The update re-reads the PR: a reopen that won the race must send its post, not lose it to the state read above.
      await tx.query("update runs set status = 'skipped', posted = null, why = 'the PR was closed before the review was posted', post_position = null, post_claimed_at = null where id = $1 and status = 'done' and posted = 'pending' and exists (select 1 from prs p where p.repo = runs.repo and p.number = runs.number and not p.open and not p.merged)", [run.id]);
      await markDue(tx, run);
    };
    const moved = r.kind !== "oneoff" && text(r.current) !== run.head;
    // A review of the PR's change against another base branch (a retarget since it was queued) is never posted: it is another change's.
    const reviewed = typeof r.reviewed_base === "string" ? r.reviewed_base : undefined;
    const otherBase = (base: unknown) => reviewed !== undefined && typeof base === "string" && base !== "" && base !== reviewed;
    const skipRetargeted = (tx: Tx) => tx.query("update runs set status = 'skipped', posted = null, why = 'superseded: the base branch changed before the review was posted', post_position = null, post_claimed_at = null where id = $1 and status = 'done' and posted = 'pending'", [run.id]).then(() => markDue(tx, run));
    let have: { reviews: Set<string>; comments: Set<string> } | undefined;
    // A post sent before (its outcome lost, or refused while some of its line comments landed) is checked on the PR first.
    if (r.sent === true) {
      const key = `${run.repo}#${run.number}`;
      if (!marks.has(key)) {
        // The markers are a network read per item: its post stays owed, unclaimed, for the continuation pass.
        if (!passRoom(ctx)) break;
        marks.set(key, await markers(ctx, run).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
      }
      const got = marks.get(key);
      if (isPassCut(got)) break;
      if (got instanceof Error) {
        // The post may have landed even though its markers cannot be read now: settle nothing, so a later read can still
        // confirm it posted (and its findings gate) or show it never landed.
        console.warn(`code-review: the posts on ${key} could not be read, tried again in 5 minutes: ${got.message.slice(0, 200)}`);
        await ctx.db.tx(async (tx) => {
          // Claimed again (by this pass) with its bound five minutes off, so an unclaimed re-send waits too.
          await tx.query(`update runs set post_position = coalesce(post_position, $2), post_claimed_at = now() - interval '${POST_CONFIRM}' + interval '5 minutes' where id = $1`, [run.id, position]);
          await markDue(tx, run, new Date(Date.now() + 5 * 60_000));
        });
        continue;
      }
      have = got;
    }
    // The review landed at its head: it is posted, and its line comments still missing (if any) are sent below.
    const landed = have?.reviews.has(`${run.id}@${run.head}`) === true;
    if (closed && !landed) {
      await ctx.db.tx(skipClosed);
      continue;
    }
    // The claim's time marks the last send: an answer waiting on a line comment re-sent here keeps waiting for it (resolveThreads).
    const settle = (tx: Tx) => tx.query("update runs set posted = 'posted', post_claimed_at = now() where id = $1 and posted = 'pending'", [run.id]).then(async (u) => {
      if (u.rowCount) {
        await cover(tx, run);
        await markDue(tx, run);
      }
    });
    if (landed && (moved || otherBase(r.current_base))) {
      await ctx.db.tx(settle);
      continue;
    }
    if (!moved && otherBase(r.current_base)) {
      await ctx.db.tx(skipRetargeted);
      continue;
    }
    if (moved) {
      await ctx.db.tx(async (tx) => {
        await tx.query("update runs set posted = 'refused', why = 'the pull request moved on before the review was posted' where id = $1 and posted = 'pending'", [run.id]);
        await markDue(tx, run);
      });
      continue;
    }
    // The feed's `prs` row can lag a push: GitHub's live head decides, so a review the PR has moved past is settled before
    // a post GitHub would refuse. A read that fails still sends: github_pr_review re-reads and refuses a genuine move.
    if (!landed && r.kind !== "oneoff") {
      let liveHead: string | undefined;
      let liveBase: string | undefined;
      try {
        if (!passRoom(ctx)) break;
        ({ head: liveHead, base_ref: liveBase } = await liveFacts(ctx, run.repo, run.number));
      } catch (e) {
        if (isPassCut(e)) break;
        console.warn(`code-review: the live facts of ${run.repo}#${run.number} could not be read, so its post is sent: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
      }
      if (liveHead !== undefined && liveHead !== run.head) {
        await ctx.db.tx(async (tx) => {
          await tx.query("update runs set status = 'skipped', posted = null, why = 'superseded: the pull request moved on before the review was posted', post_position = null, post_claimed_at = null where id = $1 and status = 'done' and posted = 'pending'", [run.id]);
          await markDue(tx, run);
          // GitHub's head is newer than the row: the next pass reads the PR live, so it advances to the live head rather than
          // reconciling this stale one and buying a review GitHub would refuse.
          await tx.query("update due set drift = true where repo = $1 and number = $2", [run.repo, run.number]);
        });
        continue;
      }
      if (liveHead !== undefined && otherBase(liveBase)) {
        await ctx.db.tx(async (tx) => {
          await skipRetargeted(tx);
          // The row has not seen the retarget yet: the next pass reads the PR live and reviews it on its new base.
          await tx.query("update due set drift = true where repo = $1 and number = $2", [run.repo, run.number]);
        });
        continue;
      }
    }
    const sent = await ctx.db.tx(async (tx) => {
      // Still owed as selected (another pass may have claimed it meanwhile): unclaimed, or its claim past the bound, at the same send.
      const tries = Number((await tx.query(`select post_tries from runs where id = $1 and posted = 'pending' and post_tries = $2 and (post_position is null or post_claimed_at < now() - interval '${POST_CONFIRM}') for update`, [run.id, Number(r.post_tries)])).rows[0]?.post_tries ?? -1);
      if (tries < 0) return [];
      const calls = (await postOf(ctx, run.id, position, tries + 1, tx)).filter((c) => (c.tool === "github_pr_review" ? !landed : !have?.comments.has(c.ref ?? "")));
      // A reply holds a bounded number of effects: a post that doesn't fit waits for the next pass, unclaimed.
      if (out.length + calls.length > budget) return undefined;
      // Its review is on the PR (the findings with it, in its body): posted now, the missing line comments sent once more.
      if (landed) {
        await settle(tx);
        await storeTail(tx, position, calls);
        return calls;
      }
      await tx.query("update runs set post_position = $2, post_claimed_at = now(), post_tries = post_tries + 1 where id = $1", [run.id, position]);
      await storeTail(tx, position, calls);
      await markDue(tx, run, new Date(Date.now() + POST_CONFIRM_MS));
      return calls;
    });
    if (!sent) break;
    out.push(...sent);
  }
  return out;
}

/** The review and line-comment markers this install posted on the PR (github's `pr_review_runs`): reviews as `run@commit`, line comments as their call refs. */
async function markers(ctx: HostApi, at: { repo: string; number: number }): Promise<{ reviews: Set<string>; comments: Set<string> }> {
  const got = await passRead(ctx, "reading a PR's posted reviews", () => readTool(ctx, "github", "pr_review_runs", { repo: at.repo, number: at.number }));
  const list = (k: string) => (isMap(got) && Array.isArray(got[k]) ? got[k].filter(isMap) : []);
  return { reviews: new Set(list("reviews").map((x) => `${text(x.run)}@${text(x.commit)}`)), comments: new Set(list("comments").map((x) => `${text(x.run)}${LINE}${text(x.finding)}`)) };
}
