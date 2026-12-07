// Code review's posting (docs/design/code-review.md "Posting") for a write record the AI reviewer approved: the code-review executor calls `preview` (what the card shows) and `execute` (what is posted) through /internal/review routes. Each write goes as the actor client.ts's actorFor picks (docs/design/github-identity.md: the App where installed with the op's permissions, else the owner), signed with the AidenHQ footer. A review is only ever a COMMENT (on a gated repo the merge queue asks code review's verdict itself); the `aidenhq/review` commit status only mirrors that verdict.
// A thread is Aiden's own when its first comment carries our finding marker and is by the owner or the App (live login): model text can't write a marker (review-render.ts escapes `<`). Every request goes through github.ts's `guard`.
import type { z } from "zod";
import { withFooter } from "@aidenhq/sdk/attribution";
import type { GitHubAccess, Op } from "./client.js";
import type { GitHubApp } from "./github-app.js";
import { GitHub, GitHubRefused, RESOLVE_MAX, objectRef, reviewCommentId, type Ref } from "./github.js";
import {
  ACK_HEAD, FINDING_MARK, SCALES, comboText, NoticeArgsSchema, PostArgsSchema, ReplyArgsSchema, RUN_MARK, STATUS_CONTEXT, StatusArgsSchema, anchors, counts, renderNotice,
  plain, renderReview, renderStatus, rightLines, type NoticeArgs, type Placed, type PostArgs, type ReplyArgs, type StatusArgs,
} from "./review-render.js";

/** The kernel cuts the card's details at this many characters: a review that can't be shown whole is refused. */
const CARD_MAX = 79_000;

/** The owner's login or the App's bot (`<slug>[bot]` on REST, `<slug>` on GraphQL). */
export type Who = { login: string; bot: boolean; identity: "owner" | "app" };
export type Writer = { gh: GitHub; who: Who };
type Author = { login?: string; type?: string; __typename?: string } | null | undefined;
/** Same login and same kind: a person can't pass for a bot of that name, or the reverse. */
const isWho = (who: Who, a: Author) => Boolean(a?.login) && norm(a!.login!) === norm(who.login) && ((a!.type ?? a!.__typename) === "Bot") === who.bot;
const AGENT = "Aiden";
export interface Thread {
  id: string;
  resolved: boolean;
  outdated: boolean;
  path: string;
  line: number | null;
  finding: string | null;
  comment: number;
  /** First comment carries a finding marker and is by the owner or the App: Aiden's own thread. */
  ours: boolean;
  author: string;
  /** Cut; untrusted (a stranger's or another reviewer's). */
  body: string;
  bot: boolean;
  can_resolve: boolean;
  url: string;
  run: string | null;
  /** Oldest first; untrusted text. */
  replies: { id: number; author: string; body: string }[];
}
/** github_pr_threads: unresolved threads (all with `include_resolved`), compact, held to `budget` characters from `offset`; the rest is named, never cut. */
export function compactThreads(threads: Thread[], opts: { include_resolved?: boolean; offset?: number } = {}, budget = 8_000): Record<string, unknown> {
  const wanted = opts.include_resolved ? threads : threads.filter((t) => !t.resolved);
  const offset = opts.offset ?? 0;
  const shown: unknown[] = [];
  let used = 0;
  for (const t of wanted.slice(offset)) {
    const last = t.replies.at(-1) ?? { author: t.author, body: t.body };
    const item = {
      id: t.id, comment: t.comment, at: `${t.path}:${t.line ?? "?"}`, ...(t.resolved ? { resolved: true } : {}), ...(t.outdated ? { outdated: true } : {}),
      ...(t.finding ? { finding: t.finding } : {}), author: t.author, ...(t.replies.length ? { first: t.body.slice(0, 300) } : {}), last: { author: last.author, body: last.body.slice(0, 500), ...(last.body.length > 500 ? { clipped: `500 of ${last.body.length} characters` } : {}) }, replies: t.replies.length,
    };
    const size = JSON.stringify(item).length;
    if (shown.length > 0 && used + size > budget) break;
    shown.push(item);
    used += size;
  }
  const left = wanted.length - offset - shown.length;
  return {
    threads: shown,
    ...(opts.include_resolved ? {} : { resolved_hidden: threads.length - wanted.length }),
    ...(left > 0 ? { more: `${left} more threads: call with offset: ${offset + shown.length}` } : {}),
  };
}
/** A review comment's 64-bit id is `fullDatabaseId` (a JSON string); `databaseId` is 32-bit and deprecated. */
type RawComment = { fullDatabaseId?: string | null; url: string; body: string; author: { __typename: string; login: string } | null };
type RawThread = { id: string; isResolved: boolean; isOutdated: boolean; viewerCanResolve: boolean; path: string; line: number | null; comments: { nodes: RawComment[] } };
type GhPr = { state: string; merged?: boolean; draft?: boolean; head: { sha: string }; base: { sha: string; ref: string } };
type Kind = "post" | "notice" | "status" | "reply";

/** The AI reviewer's card: the rendered review and every comment at the largest text scale that fits CARD_MAX (findings and threads stay, texts shrink to titles). The post renders at the same scale, so what is posted is what was approved. */
function card(a: PostArgs): { details: string; comments: Placed[]; scale: number } {
  const r = a.review;
  let out = { details: "", comments: [] as Placed[], scale: 0 };
  for (const scale of SCALES) {
    const { summary, comments } = renderReview(r, a.run, { gated: a.gated, card: true, scale, tier: a.tier, tier_why: a.tier_why, first: a.first });
    const details = [
      // Command words are named, not shown (`card`): `aiden review` lines read like instructions to the reviewer, which refused whole reviews as prompt injection.
      `Review summary (event COMMENT, at commit ${r.head}):`, "", summary, "",
      ...comments.flatMap((m) => [`--- inline comment on ${m.path}:${m.line} ---`, "", m.body, ""]),
      "(A comment whose line isn't on the diff goes on the nearest diff line of its file, or on the file, saying where it is.)",
      ...(a.resolve.length ? ["", `Resolves Aiden's own threads for findings: ${a.resolve.join(", ")} (only those it posted, and only if no longer reported).`] : []),
    ].join("\n");
    out = { details, comments, scale };
    if (details.length <= CARD_MAX) break;
  }
  return out;
}

/** The explicit target must be the review's own: a review of another repo, pull request or commit is refused. */
function target(a: PostArgs): PostArgs {
  const r = a.review;
  if (r.repo.toLowerCase() !== a.repo.toLowerCase() || r.pr !== a.pr || r.head !== a.head) throw new GitHubRefused(`the review is of ${r.repo}#${r.pr} at ${r.head.slice(0, 12)}, not ${a.repo}#${a.pr} at ${a.head.slice(0, 12)}`);
  return a;
}
const RUN_RE = /<!-- aidenhq-review-run: ([A-Za-z0-9_.-]{1,64}) -->/;
const norm = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
const split = (repo: string): Ref => { const [owner, name] = repo.split("/"); return { owner: owner!, repo: name!, number: 0 }; };
const api = (r: Ref) => `/repos/${r.owner}/${r.repo}`;

/** Two notice texts that differ at most in the head their footer names (`<sub>abc1234 · …`). */
const sameWords = (a: string | undefined, b: string) => a !== undefined && a.replace(/<sub>[0-9a-f]{7,40}/, "<sub>") === b.replace(/<sub>[0-9a-f]{7,40}/, "<sub>");

export class ReviewPoster {
  private readonly ackTail = new Map<string, Promise<unknown>>();
  /** An acknowledgement the writer replaced (the owner's, before the App), by `<pr>:<old id>`: the new comment's id. */
  private readonly replaced = new Map<string, number>();
  constructor(
    private readonly gh: GitHub,
    private readonly access: Pick<GitHubAccess, "identity" | "actorFor" | "connected">,
    private readonly onFailure?: (err: unknown) => void,
    private readonly app?: Pick<GitHubApp, "identity">,
  ) {}

  private async owner(): Promise<Who> {
    return { login: (await this.access.identity()).login, bot: false, identity: "owner" };
  }

  private async attempt(repo: string, op: Op): Promise<Writer> {
    const actor = await this.access.actorFor({ repo }, op);
    const { login } = await actor.identity();
    return { gh: this.gh.with(actor), who: { login: norm(login), bot: actor.kind === "app", identity: actor.kind } };
  }

  /** Who may own a thread: the owner (while signed in), and the App's bot while an App is set up (also threads it started before a switch). */
  private async ourIdentities(): Promise<Who[]> {
    const bot = await this.app?.identity();
    // The owner's login only names threads the owner posted: a sign-in that lapsed must not stop the App posting its own.
    const owner = this.access.connected() ? await this.owner() : undefined;
    return [...(owner ? [owner] : []), ...(bot ? [{ login: norm(bot.login), bot: true, identity: "app" as const }] : [])];
  }

  /** A PR's review threads, ours (first comment has a finding marker, by the owner or App) and anyone's, replies included. Read as the owner, or as `gh` (the writer: `can_resolve` is then its own). */
  async threads(ref: Ref, gh: GitHub = this.gh): Promise<Thread[]> {
    const us = await this.ourIdentities();
    const out: Thread[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const d: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawThread[] } } | null } | null } = await gh.graphql("reviewThreads", { owner: ref.owner, name: ref.repo, number: ref.number, after });
      const t = d.repository?.pullRequest?.reviewThreads;
      if (!t) throw new GitHubRefused(`couldn't read ${ref.owner}/${ref.repo}#${ref.number}'s review threads`);
      for (const n of t.nodes) {
        const [first, ...rest] = n.comments.nodes;
        // Without a usable first-comment id (what a reply names and the service records) skip the thread and its replies rather than fail the read.
        const comment = first ? reviewCommentId(first) : null;
        if (!first || comment === null) continue;
        const finding = FINDING_MARK.exec(first.body)?.[1] ?? null;
        const author = first.author?.login ?? "";
        out.push({
          id: n.id, comment, run: RUN_RE.exec(first.body)?.[1] ?? null, resolved: n.isResolved, outdated: n.isOutdated, path: n.path, line: n.line, finding,
          ours: finding !== null && us.some((w) => isWho(w, first.author)), author, body: first.body.slice(0, 600), bot: first.author?.__typename === "Bot", can_resolve: n.viewerCanResolve, url: first.url,
          replies: rest.flatMap((c) => { const id = reviewCommentId(c); return id === null ? [] : [{ id, author: c.author?.login ?? "", body: c.body.slice(0, 2000) }]; }),
        });
      }
      if (!t.pageInfo.hasNextPage) break;
      after = t.pageInfo.endCursor;
    }
    return out;
  }

  /** Resolves the listed threads that are Aiden's own (`mine`: the service's record) and still open, as the writer; others are reported, never touched; a thread the writer may not resolve (the App, on an owner-started one) is skipped with that reason. */
  async resolve(ref: Ref, wanted: { thread_ids?: string[]; finding_ids?: string[] }, mine: (t: Thread) => boolean, w: Writer): Promise<{ resolved: string[]; skipped: { thread: string; why: string }[] }> {
    const all = (await this.threads(ref, w.gh)).map((t) => ({ ...t, ours: mine(t) }));
    const open: string[] = [];
    const skipped: { thread: string; why: string }[] = [];
    const picks = new Map<string, string>();
    for (const id of wanted.thread_ids ?? []) picks.set(id, all.some((t) => t.id === id) ? "" : "no such thread on this pull request");
    for (const f of wanted.finding_ids ?? []) { const t = all.find((x) => x.finding === f && x.ours && !x.resolved) ?? all.find((x) => x.finding === f); if (t) picks.set(t.id, ""); else skipped.push({ thread: f, why: "no thread for that finding" }); }
    for (const [id, missing] of picks) {
      const t = all.find((x) => x.id === id);
      if (!t) skipped.push({ thread: id, why: missing });
      else if (!t.ours) skipped.push({ thread: id, why: "not a thread code review recorded as its own" });
      else if (t.resolved) skipped.push({ thread: id, why: "already resolved" });
      else if (!t.can_resolve) skipped.push({ thread: id, why: `GitHub doesn't let ${w.who.identity === "app" ? "AidenHQ's GitHub App" : "the owner"} resolve it` });
      else open.push(id);
    }
    const resolved = open.length ? await w.gh.resolveThreads(open.slice(0, RESOLVE_MAX)) : [];
    for (const id of open) if (!resolved.includes(id)) skipped.push({ thread: id, why: "GitHub didn't resolve it" });
    return { resolved, skipped };
  }

  /** Right-side lines per changed file where comments may land on the reviewed commit's diff, from the PR's current merge base (never the review's stored base, which goes stale once the branch moves or Ship merges main in); a file with no patch (binary, too large) has none and takes a file comment. */
  private async diffLines(ref: Ref, gh: GitHub, pr: GhPr, head: string): Promise<Map<string, Set<number>>> {
    const files: { filename: string; patch?: string }[] = [];
    if (pr.head.sha === head) {
      // The reviewed head is the PR's: GitHub computes its files (up to 3,000, paged) from the merge base.
      for (let page = 1; page <= 30; page++) {
        const fs = await gh.request<{ filename: string; patch?: string }[]>("GET", `${api(ref)}/pulls/${ref.number}/files`, { query: { per_page: 100, page } });
        files.push(...fs);
        if (fs.length < 100) break;
      }
    } else {
      // The PR has moved on: compare the base branch tip to the reviewed head and anchor from that merge base. Both reads are Contents, which a review's writer (pull requests) needn't hold, so they go as the client picks (App where it may, else owner).
      const tip = await this.gh.request<{ commit?: { sha?: string } }>("GET", `${api(ref)}/branches/${encodeURIComponent(pr.base.ref)}`);
      if (!tip.commit?.sha) throw new GitHubRefused(`couldn't read ${ref.owner}/${ref.repo}'s base branch ${pr.base.ref}`);
      const compared = await this.gh.request<{ merge_base_commit?: { sha?: string }; files?: { filename: string; patch?: string }[] }>("GET", `${api(ref)}/compare/${tip.commit.sha}...${head}`, { query: { per_page: 1 } });
      if (!compared.merge_base_commit?.sha) throw new GitHubRefused(`GitHub's compare of ${ref.owner}/${ref.repo} ${tip.commit.sha.slice(0, 12)}...${head.slice(0, 12)} has no merge base`);
      // GitHub lists at most 300 files: findings past them go in the summary without a thread.
      files.push(...(compared.files ?? []));
    }
    return new Map(files.map((f) => [f.filename, f.patch ? rightLines(f.patch) : new Set<number>()]));
  }

  private async pull(ref: Ref, gh: GitHub = this.gh): Promise<GhPr> {
    const pr = await gh.request<GhPr>("GET", `${api(ref)}/pulls/${ref.number}`, {});
    // A merged PR still takes a review; a closed one doesn't.
    if (pr.state !== "open" && !pr.merged) throw new GitHubRefused(`${ref.owner}/${ref.repo}#${ref.number} isn't open or merged`);
    return pr;
  }

  /** The acknowledgement comment: the one the service recorded (`id`), edited in place by its author; with no id (a create whose answer was lost) the PR's comments are searched for this writer's notice, so an uncertain create is reconciled rather than duplicated; else (none, deleted, or the other identity's) a new one. */
  private async ack(ref: Ref, text: string, w: Writer, recorded?: number): Promise<{ id: number; url: string; object: string }> {
    // One at a time per PR: two notices filed before the first new ack's id is recorded both carry the owner's old one, and the second must edit the first's comment.
    const k = objectRef(ref);
    const run = (this.ackTail.get(k) ?? Promise.resolve()).then(async () => {
      const id = recorded ? (this.replaced.get(`${k}:${recorded}`) ?? recorded) : undefined;
      const made = await this.ackOnce(ref, text, w, id);
      if (recorded && made.id !== recorded) this.replaced.set(`${k}:${recorded}`, made.id);
      return made;
    });
    // ignore: the lock's tail ignores a failed step; its own caller gets the error
    this.ackTail.set(k, run.catch(() => {}));
    return run;
  }

  private async ackOnce(ref: Ref, text: string, w: Writer, id?: number): Promise<{ id: number; url: string; object: string }> {
    const signed = withFooter(text, AGENT);
    id ??= await this.ackComment(ref, w);
    if (id) {
      // Read first: a notice whose words are already there writes nothing, the footer's head aside (a push leaving the status unchanged edits nothing).
      const have = await this.gh.request<{ html_url: string; body?: string; user?: Author }>("GET", `${api(ref)}/issues/comments/${id}`, {}).catch((e: Error) => { if (/\b404\b/.test(e.message)) return undefined; throw e; });
      if (have && isWho(w.who, have.user)) {
        const ok = sameWords(have.body, signed) ? have : await w.gh.request<{ html_url: string }>("PATCH", `${api(ref)}/issues/comments/${id}`, { body: { body: signed } }).catch((e: Error) => { if (/\b404\b/.test(e.message)) return undefined; throw e; });
        if (ok) return { id, url: ok.html_url, object: `${objectRef(ref)}/comment/${id}` };
      }
    }
    const made = await w.gh.request<{ id: number; html_url: string }>("POST", `${api(ref)}/issues/${ref.number}/comments`, { body: { body: signed } });
    return { id: made.id, url: made.html_url, object: `${objectRef(ref)}/comment/${made.id}` };
  }

  /** The PR's acknowledgement comment for a notice whose id isn't known (a lost create is found, not remade). Only a comment that is a notice counts: the generated `ACK_HEAD` (marker and bold status on its first line) by this writer; a person using the same login can quote a notice's Markdown in an ordinary comment, which must never be edited. Undefined when none or unreadable. */
  private async ackComment(ref: Ref, w: Writer): Promise<number | undefined> {
    let last: number | undefined;
    for (let page = 1; page <= 10; page++) {
      // ignore: a failed comment read reads as no earlier comments
      const cs = await this.gh.request<{ id: number; body?: string; user?: Author }[]>("GET", `${api(ref)}/issues/${ref.number}/comments`, { query: { per_page: 100, page } }).catch(() => undefined);
      if (!cs) return last;
      for (const c of cs) if (isWho(w.who, c.user) && ACK_HEAD.test(c.body ?? "")) last = c.id;
      if (cs.length < 100) break;
    }
    return last;
  }

  /** What the card shows and the record binds to, from the args alone (no GitHub call: the plan must come out the same each time). */
  preview(kind: Kind, args: unknown): { facts: Record<string, string>; targets: Record<string, unknown> } {
    if (kind === "status") {
      const a = StatusArgsSchema.parse(args);
      const s = renderStatus(a);
      return {
        facts: {
          target: `${a.repo}#${a.pr} @ ${a.head.slice(0, 7)}`,
          sentence: `Set the commit status ${STATUS_CONTEXT} on ${a.repo}#${a.pr} to ${s.state}.`,
          changes: `One commit status on ${a.head.slice(0, 12)}, as AidenHQ's GitHub App where it is installed with the permission, else as the owner: code review's verdict on that commit, in fixed words.`,
          details: `${s.state}: ${s.description}`,
        },
        targets: { [`${a.repo}#${a.pr}`]: { repo: a.repo, ref: `pull/${a.pr}`, commit: a.head, base_sha: null } },
      };
    }
    if (kind === "reply") {
      const a = ReplyArgsSchema.parse(args);
      return {
        facts: {
          target: `${a.repo}#${a.pr} @ ${a.head.slice(0, 7)}`,
          sentence: `Reply on a code review finding's thread on ${a.repo}#${a.pr}.`,
          changes: "One reply on Aiden's own review thread, as AidenHQ's GitHub App where it is installed with the permission (else the owner), signed by AidenHQ: the agent's answer to the finding (fixed, disputed, by design or won't fix, and why).",
          details: a.body,
        },
        targets: { [`${a.repo}#${a.pr}`]: { repo: a.repo, ref: `pull/${a.pr}`, commit: a.head, base_sha: null } },
      };
    }
    if (kind === "notice") {
      const n = NoticeArgsSchema.parse(args);
      return {
        facts: {
          target: `${n.repo}#${n.pr} @ ${n.head.slice(0, 7)}`,
          sentence: `Update Aiden's review notice on ${n.repo}#${n.pr}: ${n.phase}${n.reason ? ` (${n.reason})` : ""}.`,
          changes: "Edits Aiden's one acknowledgement comment on the pull request, as AidenHQ's GitHub App where it is installed with the permission, else as the owner, signed by AidenHQ. The words are fixed; no model text.",
          details: renderNotice(n),
        },
        targets: { [`${n.repo}#${n.pr}`]: { repo: n.repo, ref: `pull/${n.pr}`, commit: n.head, base_sha: null } },
      };
    }
    const a = target(PostArgsSchema.parse(args));
    const r = a.review;
    const { details, comments } = card(a);
    const c = counts(r.findings);
    if (details.length > CARD_MAX) throw new GitHubRefused(`the review is ${details.length} characters, too large for the AI reviewer to read whole (${CARD_MAX}) even with each finding's title alone`);
    return {
      facts: {
        target: `${r.repo}#${r.pr} @ ${r.head.slice(0, 7)}`,
        sentence: `Post Aiden's review of ${r.repo}#${r.pr} (${comboText(r)}: ${c.important} important, ${c.nit} nit, ${c.pre_existing} pre-existing).`,
        changes: `A GitHub review with ${comments.length} inline comment${comments.length === 1 ? "" : "s"} (one thread per important finding, on its line, the nearest diff line or its file; nits and pre-existing findings stay on the board, counted in the summary), as AidenHQ's GitHub App where it is installed with the permission, else as the owner, signed by AidenHQ.${a.resolve.length ? ` It resolves ${a.resolve.length} of its own earlier thread(s).` : ""} A comment review, never a GitHub approval or change request.`,
        details,
      },
      // The head alone: a review is of one commit, so its base moving (another merge landed) never makes it stale. Other
      // kinds keep binding the base, where what they act on is what they push or merge.
      targets: { [`${r.repo}#${r.pr}`]: { repo: r.repo, ref: `pull/${r.pr}`, commit: r.head } },
    };
  }

  /** Posts what `preview` showed; a PR closed unmerged is a failed outcome. */
  async execute(kind: Kind, args: unknown): Promise<{ ok: boolean; text: string; objects: string[] }> {
    if (kind === "status") return this.status(StatusArgsSchema.parse(args));
    if (kind === "reply") return this.reply(ReplyArgsSchema.parse(args));
    return kind === "post" ? this.post(target(PostArgsSchema.parse(args))) : this.notice(NoticeArgsSchema.parse(args));
  }

  /** The reply goes only on a thread that is Aiden's own (its first comment carries our marker, by the posting identity), as code review's writer. */
  private async reply(a: ReplyArgs): Promise<{ ok: boolean; text: string; objects: string[] }> {
    const ref = { ...split(a.repo), number: a.pr };
    const w = await this.attempt(a.repo, "pr");
    await this.pull(ref);
    if (!(await this.threads(ref)).some((t) => t.comment === a.comment && t.ours)) throw new GitHubRefused(`comment ${a.comment} isn't the first comment of one of Aiden's own review threads on ${a.repo}#${a.pr}`);
    const r = await w.gh.request<{ id: number; html_url: string }>("POST", `${api(ref)}/pulls/${ref.number}/comments/${a.comment}/replies`, { body: { body: withFooter(`<!-- aidenhq-mirror -->\n${plain(a.body, 2000)}`, AGENT) } });
    return { ok: true, text: JSON.stringify({ identity: w.who.identity, login: w.who.login, reply: r.html_url }), objects: [`${objectRef(ref)}/comment/${r.id}`] };
  }

  private async notice(n: NoticeArgs): Promise<{ ok: boolean; text: string; objects: string[] }> {
    const ref = { ...split(n.repo), number: n.pr };
    const w = await this.attempt(n.repo, "issue");
    await this.pull(ref);
    const ack = await this.ack(ref, renderNotice(n), w, n.ack);
    return { ok: true, text: JSON.stringify({ identity: w.who.identity, login: w.who.login, ack: ack.url, ack_id: ack.id }), objects: [ack.object] };
  }

  /** Writes code review's verdict to the head's `aidenhq/review` status. No read first: the service files a status only when the commit's verdict changed (its `statuses` table). */
  private async status(a: StatusArgs): Promise<{ ok: boolean; text: string; objects: string[] }> {
    const ref = { ...split(a.repo), number: a.pr };
    const w = await this.attempt(a.repo, "status");
    const s = renderStatus(a);
    await w.gh.request("POST", `${api(ref)}/statuses/${a.head}`, { body: { state: s.state, context: STATUS_CONTEXT, description: s.description, target_url: `https://github.com/${a.repo}/pull/${a.pr}` } });
    return { ok: true, text: JSON.stringify({ identity: w.who.identity, login: w.who.login, state: s.state }), objects: [] };
  }

  /** The review of the commit it reviewed, even if the PR has moved on (comments then show outdated). The body is created first, without comments, then each line comment is posted on its own so one path GitHub won't resolve falls back into the body instead of refusing the whole review. Every finding gets one thread: its lines, the nearest diff line of its file, or a file comment; then the summary is updated so each row links its thread. A retry finds what it posted by the run's and findings' markers, so nothing is posted twice (markers only dedupe: the reported comment ids, the service's record of its own threads, are only those GitHub answered this attempt with). Once the review exists the rest is best-effort: a refused comment leaves its finding in the summary and the outcome still reports what was made. The acknowledgement is the service's notice, never this post. */
  private async post(a: PostArgs): Promise<{ ok: boolean; text: string; objects: string[] }> {
    const r = a.review;
    const ref = { ...split(r.repo), number: r.pr };
    const w = await this.attempt(r.repo, "pr");
    const who = w.who;
    const pr = await this.pull(ref, w.gh);
    // Look up this run's review first: a create whose answer was lost may already exist, and a retry that first read threads and diff could exhaust its attempts there and report "not posted" for a visible review.
    let review: { id: number; html_url: string; body?: string } | undefined;
    for (let page = 1; page <= 10 && !review; page++) {
      const rs = await w.gh.request<{ id: number; html_url: string; body?: string; user?: Author }[]>("GET", `${api(ref)}/pulls/${ref.number}/reviews`, { query: { per_page: 100, page } });
      // The writer's own (a review the owner posted before the App was installed is left as it is: the App posts its own).
      review = rs.find((x) => x.body?.includes(RUN_MARK(a.run)) && isWho(who, x.user));
      if (rs.length < 100) break;
    }
    const problems: string[] = [];
    const tryTo = async <T>(what: string, f: () => Promise<T>) => f().catch((e: Error) => void (this.onFailure?.(e), problems.push(`${what}: ${String(e.message).slice(0, 150)}`)));
    // With a review already on the PR the rest is best-effort: a failed read of threads or diff leaves the remaining comments in the summary instead of reporting "not posted".
    let threads: Awaited<ReturnType<ReviewPoster["threads"]>> = [];
    let threadsRead = true;
    if (review) { const read = await tryTo("reading the review's threads", () => this.threads(ref, w.gh)); threads = read ?? []; threadsRead = read !== undefined; }
    else threads = await this.threads(ref, w.gh);
    // Threads already open for a finding: the service's recorded ones, and this run's own from an earlier attempt (its run marker).
    const own = new Set(a.own);
    const earlier = new Map(threads.filter((t) => t.finding && (own.has(t.comment) || (t.run === a.run && isWho(who, { login: t.author, type: t.bot ? "Bot" : "User" })))).map((t) => [t.finding!, t.url]));
    // Only findings whose comment the AI reviewer's card showed get one (the card renders the same choice, without GitHub's view).
    const { comments: carded, scale } = card(a);
    const shown = new Set(carded.map((c) => c.id));
    // Anchors come from the PR's current merge base, never the review's stored base: Ship merges main in and that base goes stale.
    const anchored = anchors(r.findings, review ? ((await tryTo("reading the diff", () => this.diffLines(ref, w.gh, pr, r.head))) ?? new Map()) : await this.diffLines(ref, w.gh, pr, r.head));
    const place = new Map([...anchored].filter(([id]) => shown.has(id)));
    const first = renderReview(r, a.run, { place, earlier, gated: a.gated, scale, tier: a.tier, tier_why: a.tier_why, first: a.first });
    const onLines = first.comments.filter((c) => !c.file);
    // A review already on the PR is a retry's: its comments are read, never remade.
    const fresh = !review;
    if (!review) {
      // A failed create may still have made the review (timeout, lost reply): read the PR's reviews again before calling it failed, so it is neither reported not posted nor posted twice; a failing read is left to the caller's retry, which finds it by the run marker.
      review = await w.gh.request<{ id: number; html_url: string; body?: string }>("POST", `${api(ref)}/pulls/${ref.number}/reviews`, {
        body: { event: "COMMENT", commit_id: r.head, body: withFooter(first.summary, AGENT) },
      }).catch(async (e: Error) => {
        for (let page = 1; page <= 10; page++) {
          const rs = await w.gh.request<{ id: number; html_url: string; body?: string; user?: Author }[]>("GET", `${api(ref)}/pulls/${ref.number}/reviews`, { query: { per_page: 100, page } }).catch(() => []);
          const found = rs.find((x) => x.body?.includes(RUN_MARK(a.run)) && isWho(who, x.user));
          if (found) return found;
          if (rs.length < 100) break;
        }
        throw e;
      });
    }
    // The review is on the PR from here on: a later failing step must not report it as not posted or drop the comments made. Each step is tried on its own, what it made is kept, unfinished ones are named in the outcome.
    const made: { id: number; url: string; finding?: string }[] = [];
    // This run's earlier attempt (a retry after a lost answer) already made some threads, found by the run's marker that a standalone comment now carries: line ones are reported as what the patch shows, every one is skipped so nothing is made twice.
    const runThreads = threads.filter((t) => t.finding && t.run === a.run && isWho(who, { login: t.author, type: t.bot ? "Bot" : "User" }));
    const lineIds = new Set([...place].filter(([id, a]) => a !== "file" && shown.has(id)).map(([id]) => id));
    for (const t of runThreads) if (lineIds.has(t.finding!)) made.push({ id: t.comment, url: t.url, finding: t.finding! });
    // A finding whose line comment GitHub refuses (a 422 on its anchor) is unplaced, so the body carries it instead.
    const unplaced = new Set<string>();
    // One request per line comment: a path or line GitHub can't resolve refuses that comment alone, never the review. A retry whose thread read failed posts none: without that record it can't know what it already made.
    for (const c of fresh || threadsRead ? onLines : []) {
      try {
        const posted = await w.gh.request<{ id: number; html_url: string }>("POST", `${api(ref)}/pulls/${ref.number}/comments`, {
          body: { commit_id: r.head, path: c.path, line: c.line, side: "RIGHT", ...(c.start_line ? { start_line: c.start_line, start_side: "RIGHT" } : {}), body: `${RUN_MARK(a.run)}\n${c.body}` },
        });
        made.push({ id: posted.id, url: posted.html_url, finding: c.id });
      } catch (e) {
        unplaced.add(c.id);
        const why = e instanceof Error ? e.message : String(e);
        if (!/\b422\b/.test(why)) void (this.onFailure?.(e), problems.push(`line comment on ${c.path}:${c.line}: ${why.slice(0, 150)}`));
      }
    }
    for (const c of onLines) if (!made.some((m) => m.finding === c.id)) unplaced.add(c.id);
    // A finding on a file without diff lines takes a file comment (its own thread, outside the review).
    const unthreaded = new Set<string>();
    for (const c of first.comments.filter((x) => x.file)) {
      // An earlier attempt's file comment is found by its run marker: not remade, and not reported (it sits outside the review).
      if (runThreads.some((t) => t.finding === c.id)) continue;
      const f = await tryTo(`file comment on ${c.path}`, () => w.gh.request<{ id: number; html_url: string }>("POST", `${api(ref)}/pulls/${ref.number}/comments`, { body: { commit_id: r.head, path: c.path, subject_type: "file", body: withFooter(`${RUN_MARK(a.run)}\n${c.body}`, AGENT) } }));
      if (f) made.push({ id: f.id, url: f.html_url, finding: c.id });
      else unthreaded.add(c.id);
    }
    // Links: this attempt's, and an earlier one's still on the PR (a retry's review keeps its threads).
    const links = new Map<string, string>([...runThreads.map((t) => [t.finding!, t.url] as const), ...made.filter((m) => m.finding).map((m) => [m.finding!, m.url] as const)]);
    const placed = new Map([...place].filter(([id]) => !unthreaded.has(id) && !unplaced.has(id)));
    // The review's own body already says all there is when no finding got a thread link: the PUT is only for a body that changes.
    const linked = withFooter(renderReview(r, a.run, { place: placed, earlier, links, gated: a.gated, scale, tier: a.tier, tier_why: a.tier_why, first: a.first }).summary, AGENT);
    if (linked !== review.body) await tryTo("summary links", () => w.gh.request("PUT", `${api(ref)}/pulls/${ref.number}/reviews/${review!.id}`, { body: { body: linked } }));
    // A missing finding isn't proof of a fix: only threads the state service recorded as its own posts (`own`) for findings the review no longer reports, and its recheck confirmed, are resolved, and only for the PR's current head (an older head's review leaves them to the newer review).
    const present = new Set(r.findings.map((f) => f.id));
    const done = pr.head.sha === r.head ? (await tryTo("resolving threads", () => this.resolve(ref, { finding_ids: a.resolve.filter((id) => !present.has(id)) }, (t) => own.has(t.comment), w))) ?? { resolved: [], skipped: [] } : { resolved: [], skipped: [] };
    return { ok: true, text: JSON.stringify({ identity: who.identity, login: who.login, review: review.html_url, comments: made.map((m) => m.id), inline: made.length, listed: first.listed.length + unthreaded.size + unplaced.size, earlier: earlier.size, resolved: done.resolved.length, ...(done.skipped.length ? { unresolved: done.skipped.slice(0, 10) } : {}), ...(problems.length ? { problems: problems.slice(0, 5) } : {}) }), objects: made.map((m) => `${objectRef(ref)}/comment/${m.id}`) };
  }
}
