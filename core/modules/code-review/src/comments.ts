// A comment on a watched PR, handled by the work pass in log order: `aiden review`, `aiden why`, and the answers that close findings.
import { Refused, isMap, readTool, text, type HostApi } from "@aidenhq/core-sdk";
import type { Entry } from "./config.ts";
import { statusCall, type CallEffect } from "./status.ts";
import { forget, readWithin, resumable } from "./room.ts";
import { answer, answerOf } from "./findings.ts";
import type { Tx } from "./state.ts";
import { type Delivered, type Effect } from "./events.ts";
import { ask, openPrTier } from "./schedule.ts";

const AGENT = "reviewer-manager";

// The supported form only: `aiden review` alone on the comment's first line (not indented as a code example, not a longer command).
const COMMAND = /^ {0,3}aiden (?:review|recheck)(?: (?:please|now))?[.!]?\s*$/i;

// `aiden why …` in a review thread (or on the PR): a question on a review, answered by the PR reviewer. The question is the commenter's text and never enters a task.
const WHY = /^ {0,3}aiden why\b/i;

/**
 * A comment on a watched PR, handled by the work pass with its effects at `at` (the pass's position); `e` is the comment's own event.
 * `aiden review` on a pull request from someone with write access (an owner, member or collaborator) or from the install's
 * own App bot (the fleet's GitHub tools): the head's mandatory reviews run again, once for this comment. It is what a fork PR
 * under `forks: manual` waits for and how a failed or unposted review is tried again; the new run replaces the old one in the gate.
 */
export async function onComment(ctx: HostApi, tx: Tx, entry: Entry | undefined, e: Delivered, at: string): Promise<(Effect | CallEffect)[]> {
  const b = isMap(e.body) ? e.body : {};
  const d = isMap(b.data) ? b.data : {};
  const repo = text(b.resource).toLowerCase();
  const first = text(b.text).split("\n")[0] ?? "";
  // A review-thread comment is always on a pull request; a conversation comment says so.
  const onPr = e.kind === "pull_request_review_comment.created" || d.pr === true;
  if (entry && entry.repo === repo && typeof d.number === "number" && typeof d.in_reply_to === "number" && e.kind === "pull_request_review_comment.created") {
    const answered = await onReply(ctx, tx, entry, { repo, number: d.number, root: d.in_reply_to, author: text(b.author), body: text(b.text) }, at);
    if (answered) return answered;
  }
  if (entry && entry.repo === repo && onPr && e.kind === "issue_comment.created" && typeof d.number === "number") {
    const answered = await onAnswer(ctx, tx, entry, { repo, number: d.number, author: text(b.author), body: text(b.text) }, at);
    if (answered) return answered;
  }
  if (!entry || entry.repo !== repo || !onPr || typeof d.number !== "number") return [];
  // The App bot's comments are trusted only for the review command, and only when the source matched it to the App's exact login.
  if (d.author_kind !== "owner" && d.app_bot !== true) return [];
  if (WHY.test(first)) {
    if (d.author_kind !== "owner") return [];
    return [{ position: at, kind: "create_task", agent: AGENT, markers: [`why:${e.position}`], title: `Code review question: ${repo}#${d.number}`.slice(0, 200), body: `A member asked about a review on ${repo}#${d.number} (${text(b.url)}). Read the question with github_pr_threads or github_issue_read, answer it in one short comment as your handbook says, and finish.` }];
  }
  if (!COMMAND.test(first)) return [];
  const got = await openPrTier(ctx, tx, entry, repo, d.number);
  if (!got && !(await tx.query("select 1 from prs where repo = $1 and number = $2", [repo, d.number])).rowCount) {
    // A PR the module has no row for yet (open before the repo's first snapshot reached it): read live by the drift pass, and
    // the command waits a minute for its row.
    await tx.query("insert into due (repo, number, drift) values ($1, $2, true) on conflict (repo, number) do update set drift = true, ready_at = least(due.ready_at, now())", [repo, d.number]);
    await tx.query("insert into inbox (position, kind, body, ready_at) values ($1, $2, $3, now() + interval '1 minute') on conflict do nothing", [e.position, e.kind, JSON.stringify(e.body)]);
    return [];
  }
  if (!got) return [];
  const pr = { repo, number: d.number, head: got.pr.head };
  await ask(tx, got.found.cfg, { ...pr, base_ref: got.pr.base_ref }, `command:${e.position}`);
  return statusCall(tx, entry, pr, at);
}

/** Whether a login has write access to the repo, as GitHub's collaborator record says (legacy's WRITERS read). */
async function writer(ctx: HostApi, repo: string, login: string): Promise<boolean> {
  if (login.endsWith("[bot]")) return false;
  // A read that fails throws: the comment stays in the inbox and is tried again, never taken as no access.
  const got = await readWithin(ctx, "reading a permission", () => readTool(ctx, "github", "repo_permission", { repo, login }));
  return isMap(got) && got.member === true;
}

/** One page of the PR's threads, kept per reply and page so a pass that ran out of room resumes the lookup instead of reading it again. */
const threadKeys = (repo: string, number: number, root: number) => `thread:${repo}#${number}:${root}:`;

async function threadPage(ctx: HostApi, repo: string, number: number, root: number, offset: number): Promise<unknown> {
  return resumable(ctx, `${threadKeys(repo, number, root)}${offset}`, () => readWithin(ctx, "reading a PR's threads", () => readTool(ctx, "github", "github_pr_threads", { repo, number, include_resolved: true, offset })));
}

// A top-level answer's reason starts with the finding id it answers.
const NAMED = /^(`?)([A-Za-z0-9_-]{1,64})\1(?![\w-])[\s:,.;–—]*([\s\S]*)$/;

const RUN_MARK = /<!-- aidenhq-review-run: ([\w-]{1,80}) -->/;

/**
 * A reply in one of code review's own finding threads that answers it (`fixed: …`, `disputed: …`, `by design: …`, `won't fix: …`
 * with a reason), from the PR's author (not a fork's) or someone with write access: the finding closes at once and the head's status follows
 * (legacy `claims`). The thread counts only when its first comment names a review this module posted on this PR. Undefined when
 * the comment is no such answer, so the other comment handling goes on.
 */
async function onReply(ctx: HostApi, tx: Tx, entry: Entry, r: { repo: string; number: number; root: number; author: string; body: string }, position: string): Promise<CallEffect[] | undefined> {
  const said = answerOf(r.body);
  const pr = said && r.author ? await answerable(ctx, tx, r) : undefined;
  if (!said || !pr) return undefined;
  let thread: Record<string, unknown> | undefined;
  for (let offset = 0, page = 0; !thread && page < 20; page++) {
    const got = await threadPage(ctx, r.repo, r.number, r.root, offset);
    const list = isMap(got) && Array.isArray(got.threads) ? got.threads.filter(isMap) : [];
    thread = list.find((t) => t.comment === r.root);
    if (!isMap(got) || typeof got.more !== "string" || !list.length) break;
    offset += list.length;
  }
  // The lookup ended: a later answer starts its own.
  await forget(ctx.db, threadKeys(r.repo, r.number, r.root));
  const finding = typeof thread?.finding === "string" ? thread.finding : "";
  const run = RUN_MARK.exec(text(thread?.first))?.[1];
  if (!finding || !run) return undefined;
  if (!(await tx.query("select 1 from runs where id = $1 and repo = $2 and number = $3 and posted = 'posted'", [run, r.repo, r.number])).rowCount) return undefined;
  return close(tx, entry, { ...r, head: pr.head }, finding, said, position);
}

/** The open PR an answer from this author may close findings of: one with an open finding, the answerer being the PR's author (not a fork's) or someone with write access. */
async function answerable(ctx: HostApi, tx: Tx, r: { repo: string; number: number; author: string }): Promise<{ head: string } | undefined> {
  const pr = (await tx.query("select head, open, author, fork from prs where repo = $1 and number = $2", [r.repo, r.number])).rows[0];
  if (pr?.open !== true || typeof pr.head !== "string") return undefined;
  // Only a PR with an open finding costs a read of its threads or of the answerer's permission.
  if (!(await tx.query("select 1 from findings where repo = $1 and number = $2 and outcome is null limit 1", [r.repo, r.number])).rowCount) return undefined;
  const author = pr.fork !== true && text(pr.author).toLowerCase() === r.author.toLowerCase();
  return author || (await writer(ctx, r.repo, r.author)) ? { head: pr.head } : undefined;
}

/** An answer closes the finding and the head's status follows; an answer to a closed finding changes nothing. */
async function close(tx: Tx, entry: Entry, r: { repo: string; number: number; author: string; head: string }, id: string, said: { word: string; reason: string }, position: string): Promise<CallEffect[]> {
  return (await closeAll(tx, r, [{ id, said }])) ? statusCall(tx, entry, { repo: r.repo, number: r.number, head: r.head }, position) : [];
}

/** Closes each named finding; whether any closed (the head's status then follows once). */
async function closeAll(tx: Tx, r: { repo: string; number: number; author: string }, answers: { id: string; said: { word: string; reason: string } }[]): Promise<boolean> {
  let any = false;
  for (const { id, said } of answers) {
    any = (await answer(tx, { repo: r.repo, number: r.number, id }, { word: said.word, reason: said.reason.slice(0, 1400) }, `reply:${r.author}`).catch((e: unknown) => { if (e instanceof Refused) return false; throw e; })) || any;
  }
  return any;
}

// One answer starts at a line that opens with an answer word and its colon or dash; a comment may hold several.
const ANSWER_START = /^ {0,3}(?=(?:fixed|disputed|by design|won['’]?t fix)\s*(?::|[-–—]\s))/gim;

/**
 * A top-level PR comment that answers findings by naming them: `fixed: <finding id> what changed` (or disputed, by design, won't
 * fix), one per line or paragraph, from the PR's author or someone with write access. It is the one way to answer a finding the
 * review posted in its body, which has no thread of its own (the review body shows each one's id and this form). Each id must be an
 * open finding of this PR whose review was posted, so a comment that merely starts with `fixed` closes nothing. An answer whose
 * first word is no finding id (a commit sha, say) names its finding by its exact full title then a colon or dash and what changed, when exactly one open finding has that title. Fenced
 * examples are no answers. Undefined when no answer in it closes anything.
 */
async function onAnswer(ctx: HostApi, tx: Tx, entry: Entry, r: { repo: string; number: number; author: string; body: string }, position: string): Promise<CallEffect[] | undefined> {
  const all = (await tx.query("select f.id, f.title, f.outcome is null as open from findings f where f.repo = $1 and f.number = $2 and exists (select 1 from run_findings rf join runs x on x.id = rf.run where x.repo = f.repo and x.number = f.number and rf.id = f.id and x.posted = 'posted')", [r.repo, r.number])).rows.map((f) => ({ id: text(f.id), title: text(f.title).toLowerCase().trim(), open: f.open === true }));
  const answers: { id: string; said: { word: string; reason: string } }[] = [];
  // An example in a code fence is no answer.
  for (const part of r.body.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, "").split(ANSWER_START).map((x) => x.replace(/^\s*\n/, "")).filter((x) => /^ {0,3}\S/.test(x))) {
    // Like the `aiden review` command, an answer starts outside an indented code block.
    const said = answerOf(part);
    if (!said) continue;
    const named = NAMED.exec(said.reason);
    const byId = named?.[2] ? all.find((f) => f.open && f.id === named[2]) : undefined;
    if (byId) { answers.push({ id: byId.id, said: { word: said.word, reason: named?.[3] ?? "" } }); continue; }
    // The answer opens with a finding's whole title, then a colon or dash and its reason. The longest such title is the one named
    // (a closed or shared title is no reason to fall to a shorter one): it closes that finding only if exactly one open finding has it.
    for (const rest of [said.reason, named?.[3] ?? ""]) {
      const lower = rest.toLowerCase().trim();
      const hits = all.filter((f) => f.title.length > 0 && lower.startsWith(f.title) && /^\s*(?::|[–—]|-\s)/.test(lower.slice(f.title.length)));
      if (!hits.length) continue;
      const top = Math.max(...hits.map((f) => f.title.length));
      const open = hits.filter((f) => f.title.length === top && f.open);
      if (open.length === 1) answers.push({ id: open[0]!.id, said: { word: said.word, reason: rest.trim().slice(top).replace(/^[\s:,.;\-–—]+/, "") } });
      break;
    }
  }
  const pr = answers.length && r.author ? await answerable(ctx, tx, r) : undefined;
  if (!pr || !(await closeAll(tx, r, answers))) return undefined;
  return statusCall(tx, entry, { repo: r.repo, number: r.number, head: pr.head }, position);
}
