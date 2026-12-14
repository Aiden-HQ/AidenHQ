import { z, type HostApi } from "@aidenhq/core-sdk";
import { MEMBERS, Refused, type GitHub } from "./client.ts";
import { signatureOf, signer as signerOf } from "./signed.ts";

// What members asked of a PR that nobody has answered (owner, 2026-11-26): Ship fixes
// them like open findings.
//   - A review thread is open when unresolved, its first comment is a member's, and unanswered: no reply, or the latest
//     member's reply isn't AidenHQ-signed (the fixer's `fixed in <sha>` or `declined`).
//   - A conversation comment is open when a member (not the PR's `author` when given, not a bot, not a slash command, not
//     AidenHQ-signed) wrote it after `since` and no member's signed comment citing its id (`<id>:`) came after it.
// A member is an owner, member or collaborator of the repository by GitHub's association, never one of `ignore`: their
// comments neither ask, answer nor reopen.

type CommentsAsk = { since: string; author?: string | undefined; ignore?: string[] | undefined };
type OpenItem = { id: string; kind: "thread" | "comment"; author: string; path?: string; line?: number };

/** Ship's notes (its status, a quiet reminder, closing words): signed like any AidenHQ text, but they answer nothing. */
const REPORT_MARK = /^<!-- aidenhq-ship(?:-quiet|-closed)? -->/;
const MAX_PAGES = 10;
// A command, not an ask: a slash command (`/ship`) or one to AidenHQ's code review (`aiden review`, `aiden recheck`).
const COMMAND = /^\s*(\/|aiden\s+(review|recheck)\b)/i;

/** Whether a text ends with the workspace's agent signature (any agent), the kernel's default, or the generated-by footer. */
async function signer(ctx: HostApi): Promise<(text: string) => boolean> {
  const template = await signatureOf(ctx);
  return signerOf(template ? [template] : [], "end");
}
const instant = (t: string | undefined) => Date.parse(t ?? "") || 0;

const Author = z.looseObject({ __typename: z.string(), login: z.string() }).nullish();
const Comment = z.looseObject({ fullDatabaseId: z.union([z.string(), z.number()]).transform(String), body: z.string().nullish(), author: Author, authorAssociation: z.string().nullish(), createdAt: z.string().optional() });
const Info = z.looseObject({ hasPreviousPage: z.boolean(), startCursor: z.string().nullish() });
const Thread = z.looseObject({ id: z.string(), isResolved: z.boolean(), path: z.string().nullish(), line: z.number().nullish(), comments: z.looseObject({ nodes: z.array(Comment) }), last: z.looseObject({ nodes: z.array(Comment) }) });
const Page = z.looseObject({
  repository: z.looseObject({
    pullRequest: z.looseObject({ reviewThreads: z.looseObject({ pageInfo: Info, nodes: z.array(Thread) }), comments: z.looseObject({ pageInfo: Info, nodes: z.array(Comment) }) }).nullable(),
  }).nullable(),
});
type Comment = z.infer<typeof Comment>;
type Thread = z.infer<typeof Thread>;

/** Every review thread and conversation comment back to `since`, newest pages first. A read that can't reach them all refuses: a PR is never judged clear on part of its comments. */
async function readAll(gh: GitHub, owner: string, name: string, number: number, since: number): Promise<{ threads: Thread[]; comments: Comment[] }> {
  const page = async (beforeThreads: string | null, beforeComments: string | null) => {
    const pr = Page.parse(await gh.graphql("member_comments", { owner, name, number, beforeThreads, beforeComments })).repository?.pullRequest;
    if (!pr) throw new Refused(`${owner}/${name}#${number} not found`);
    return pr;
  };
  const first = await page(null, null);
  const threads = [...first.reviewThreads.nodes];
  const comments = [...first.comments.nodes];
  let t = first.reviewThreads.pageInfo;
  let c = first.comments.pageInfo;
  const moreComments = () => c.hasPreviousPage && !!c.startCursor && instant(comments[0]?.createdAt) > since;
  const moreThreads = () => t.hasPreviousPage && !!t.startCursor;
  for (let i = 0; i < MAX_PAGES && (moreThreads() || moreComments()); i++) {
    const wantT = moreThreads();
    const wantC = moreComments();
    const more = await page(wantT ? (t.startCursor ?? null) : null, wantC ? (c.startCursor ?? null) : null);
    if (wantT) {
      threads.unshift(...more.reviewThreads.nodes);
      t = more.reviewThreads.pageInfo;
    }
    if (wantC) {
      comments.unshift(...more.comments.nodes);
      c = more.comments.pageInfo;
    }
  }
  if (moreThreads() || moreComments()) throw new Refused(`${owner}/${name}#${number} has more comments than can be read, so its members' open comments can't be counted`);
  return { threads, comments };
}

export async function openMemberComments(gh: GitHub, ctx: HostApi, owner: string, name: string, number: number, ask: CommentsAsk): Promise<OpenItem[]> {
  const since = instant(ask.since);
  const signed = await signer(ctx);
  const { threads, comments } = await readAll(gh, owner, name, number, since);
  const ignored = new Set((ask.ignore ?? []).map((l) => l.toLowerCase()));
  const member = (c: Comment) => c.author?.__typename === "User" && !ignored.has(c.author.login.toLowerCase()) && MEMBERS.has(String(c.authorAssociation ?? "").toUpperCase());
  // A signed reply posted as the installed App is the install's own answer (GraphQL names a bot without its `[bot]` suffix).
  const bare = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
  const app = [...threads.flatMap((t) => t.last.nodes), ...comments].some((c) => c.author?.__typename === "Bot") ? (await gh.appIdentity())?.login : undefined;
  const replies = (c: Comment) => member(c) || (app !== undefined && c.author?.__typename === "Bot" && bare(c.author.login) === bare(app));
  const items: OpenItem[] = [];
  for (const t of threads) {
    const first = t.comments.nodes[0];
    if (t.isResolved || !first) continue;
    // The latest reply a member wrote decides (an outsider's reply neither answers nor reopens a thread). Answered: it is a
    // reply, not the opening comment itself (which code review signs too), and it is signed.
    const latest = [...t.last.nodes].reverse().find(replies) ?? first;
    if (latest.fullDatabaseId !== first.fullDatabaseId && signed(latest.body ?? "")) continue;
    if (!member(first)) continue;
    items.push({ id: `thread:${t.id}:${latest.fullDatabaseId}`, kind: "thread", author: first.author?.login ?? "", ...(t.path ? { path: t.path } : {}), ...(t.line ? { line: t.line } : {}) });
  }
  // A member's signed comment answers the comments whose ids it cites (one reply may answer a batch), never the others.
  const answers = comments.filter((c) => signed(c.body ?? "") && !REPORT_MARK.test(c.body ?? "") && replies(c)).map((c) => ({ at: instant(c.createdAt), body: c.body ?? "" }));
  for (const c of comments) {
    const body = c.body ?? "";
    const at = instant(c.createdAt);
    if (at <= since || (ask.author && c.author?.login.toLowerCase() === ask.author.toLowerCase())) continue;
    if (COMMAND.test(body) || signed(body) || REPORT_MARK.test(body) || !member(c)) continue;
    const cite = new RegExp(`(^|\\D)${c.fullDatabaseId}:`);
    if (answers.some((a) => a.at > at && cite.test(a.body))) continue;
    items.push({ id: `comment:${c.fullDatabaseId}`, kind: "comment", author: c.author?.login ?? "" });
  }
  return items;
}
