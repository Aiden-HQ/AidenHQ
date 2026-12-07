// The typed GitHub ops other modules ask the kernel for (POST /v1/codehost/:op → /ops/<op>): fetch, head, read, comment, commit, runner_token, app_token (snapshot, clone and bundle stay in service.ts). Each write goes as the actor client.ts's actorFor picks (runner_token is always the owner's, app_token always the App's). The kernel has checked the caller's grant and every field's shape; the owner's token never leaves this process: errors are scrubbed of it as a last guard.
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { join } from "node:path";
import type { Actor, GitHubAccess } from "../../connections/github-mcp/src/client.ts";
import type { GitHubApp } from "../../connections/github-mcp/src/github-app.ts";
import { withFooter, withTrailer } from "@aidenhq/sdk/attribution";

export type OpsContext = {
  access: GitHubAccess;
  cache: (s: { org: string; name: string; slug: string }) => Promise<string>;
  git: (dir: string, args: string[], token?: string) => Promise<string>;
  fetchRemote: (s: { org: string; name: string; slug: string }, name: string) => Promise<{ dir: string; ref: string; sha: string }>;
  cacheDir: string;
  feedWatched: (slug: string, repo: { isFork?: boolean; isArchived?: boolean }) => boolean;
  /** The change feed's open PRs of a repo; undefined unless a pass read it recently (feed.ts openPrs). */
  openPrs: (slug: string) => { n: number; head: string; base_ref: string; head_ref: string; draft: boolean; fork: boolean; created_at: string }[] | undefined;
  initBare: (dir: string) => Promise<void>;
  ours: (ref: string) => Promise<boolean>;
  app?: Pick<GitHubApp, "installed" | "mint" | "identity">;
};
type Body = Record<string, any>;
/** `actor`: who served a write (header x-aidenhq-actor), so the kernel clears the owner's sign-in need only on the owner's success. */
type Answer = { status: number; json?: unknown; text?: string; stream?: Readable; actor?: Actor["kind"] };

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const slugOf = (repo: unknown) => {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(String(repo ?? ""));
  if (!m) throw fail(400, `${String(repo)} is not owner/name`);
  return { slug: `${m[1]}/${m[2]}`, org: m[1]!, name: m[2]! };
};

// A PR's state as callers read it: sessions (merged, its merge commit, whether the change feed watches the repo), apps-mcp
// (open, draft, created) and the Fleet Steward's owner-task recheck (whether the owner reviewed it, read against `self`, the
// owner's own login, which the answer carries on `repository`).
const PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    isFork isArchived
    pullRequest(number: $number) {
      number url state isDraft createdAt closedAt mergedAt mergeCommit { oid }
      reviews(last: 50) { nodes { author { login } state submittedAt body } }
    }
  }
}`;

async function ok(ctx: OpsContext, method: string, path: string, body?: unknown, o?: { accept?: string }) {
  const r = await ctx.access.rest(method, path, body, o);
  if (r.status >= 300) throw fail(r.status === 409 ? 409 : 502, `GitHub ${method} ${path.split("?")[0]}: ${r.status} ${r.body?.message ?? ""}`.trim());
  return r;
}

async function bundleOf(ctx: OpsContext, s: ReturnType<typeof slugOf>, ref: string): Promise<Answer> {
  const dir = await ctx.cache(s);
  const token = await ctx.access.token();
  const branches = new Map<string, string>();
  let head: string | undefined;
  if (ref === "refs/heads/*") {
    await ctx.git(dir, ["fetch", "--quiet", "--no-tags", `https://github.com/${s.slug}.git`, "+refs/heads/*:refs/fetched/heads/*"], token);
    for (const line of (await ctx.git(dir, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/fetched/heads/"])).split("\n").filter(Boolean)) {
      const [sha, name] = line.split(" ");
      branches.set(`refs/heads/${name!.slice("refs/fetched/heads/".length)}`, sha!);
    }
    const def = String((await ok(ctx, "GET", `/repos/${s.slug}`)).body?.default_branch ?? "");
    head = branches.has(`refs/heads/${def}`) ? `refs/heads/${def}` : undefined;
  } else if (ref.startsWith("refs/heads/")) {
    const f = await ctx.fetchRemote(s, ref.slice("refs/heads/".length));
    branches.set(ref, f.sha);
    head = ref;
  } else {
    await ctx.git(dir, ["fetch", "--quiet", "--no-tags", `https://github.com/${s.slug}.git`, `+${ref}:refs/fetched/pull`], token);
    branches.set(ref, await ctx.git(dir, ["rev-parse", "--verify", "refs/fetched/pull^{commit}"]));
  }
  if (!branches.size) throw fail(404, `${s.slug} has no branches`);
  return { status: 200, stream: await packBundle(ctx, dir, branches, head) };
}

/** A git bundle of `refs` (name → sha, objects from the cache clone `objects`), HEAD on `head` when given: a scratch bare repo borrows the cache's objects so the bundle holds those refs alone. Sent from the open file, gone from disk at once. */
export async function packBundle(ctx: Pick<OpsContext, "cacheDir" | "git" | "initBare">, objects: string, refs: Map<string, string>, head?: string): Promise<Readable> {
  const tmp = mkdtempSync(join(ctx.cacheDir, "bundle-")), file = join(tmp, "repo.bundle"), bare = join(tmp, "repo.git");
  try {
    await ctx.initBare(bare);
    writeFileSync(join(bare, "objects", "info", "alternates"), `${join(objects, "objects")}\n`);
    for (const [name, sha] of refs) await ctx.git(bare, ["update-ref", name, sha]);
    if (head) await ctx.git(bare, ["symbolic-ref", "HEAD", head]);
    await ctx.git(bare, ["bundle", "create", "--quiet", file, ...(head ? ["HEAD"] : []), ...refs.keys()]);
    const stream = createReadStream(file);
    await once(stream, "open");
    return stream;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function read(ctx: OpsContext, s: ReturnType<typeof slugOf>, b: Body): Promise<Answer> {
  if (b.kind === "pr") {
    const r = await ok(ctx, "POST", "/graphql", { query: PR_QUERY, variables: { owner: s.org, repo: s.name, number: b.number } });
    // An error is no answer: the caller waits and asks again.
    const noAnswer = () => fail(502, `GitHub has no readable ${s.slug}#${b.number}: ${JSON.stringify(r.body?.errors ?? []).slice(0, 200)}`);
    // GitHub's own NOT_FOUND is its word that the repository or PR is not there (the nulls below), not a failure.
    const nulled = r.body?.data?.repository === null || r.body?.data?.repository?.pullRequest === null;
    const gone = nulled && r.body.errors?.length && r.body.errors.every((e: any) => e?.type === "NOT_FOUND");
    if (r.body?.errors?.length && !gone) throw noAnswer();
    const data = r.body?.data;
    if (!data || typeof data !== "object") throw noAnswer();
    const repo = data.repository;
    if (repo === null) return { status: 200, json: { repository: null } };
    if (!repo || typeof repo !== "object") throw noAnswer();
    // Whether the change feed watches the repo, so a consumer that waits on its events (sessions) knows they will come, and the
    // owner's own login so a reader can tell the owner's reviews from anyone else's (the Steward's recheck). A login that can't be
    // read is left out: the reader then judges the reviews alone.
    const self = await ctx.access.identity().then((i) => i.login, () => undefined);
    return { status: 200, json: { ...data, repository: { ...repo, feedWatched: ctx.feedWatched(s.slug, repo), ...(self ? { self } : {}) } } };
  }
  if (b.kind === "feed_prs") {
    // The change feed's snapshot, never a GitHub read: a repo the feed doesn't watch, or hasn't read recently, is no answer (503).
    const snap = ctx.openPrs(s.slug);
    if (!snap) throw fail(503, `the change feed hasn't read ${s.slug} recently: its open pull requests are asked for again`);
    // The head repo's name is known only for a same-repo PR (the feed records whether it is a fork).
    return { status: 200, json: snap.map((p) => ({ number: p.n, sha: p.head, base: p.base_ref, head_repo: p.fork ? null : s.slug, head_ref: p.head_ref, draft: p.draft, created_at: p.created_at })) };
  }
  const prs: { number: number; sha: string; base: string; head_repo: string | null; head_ref: string | null; draft: boolean; created_at: string | null }[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = (await ok(ctx, "GET", `/repos/${s.slug}/pulls?state=open&per_page=100&page=${page}`)).body as any[];
    for (const p of r) prs.push({ number: p.number, sha: p.head?.sha, base: p.base?.ref, head_repo: p.head?.repo?.full_name ?? null, head_ref: p.head?.ref ?? null, draft: !!p.draft, created_at: p.created_at ?? null });
    if (r.length < 100) break;
  }
  return { status: 200, json: prs };
}

async function commit(ctx: OpsContext, s: ReturnType<typeof slugOf>, b: Body): Promise<Answer> {
  // GitHub makes the commit (createCommitOnBranch) as the actor with no custom author, bound to `parent` (expectedHeadOid): a moved branch refuses it.
  const actor = await ctx.access.actorFor({ repo: s.slug }, "contents");
  const [headline, ...rest] = withTrailer(String(b.message), String(b.module ?? "AidenHQ")).split("\n");
  const input = {
    branch: { repositoryNameWithOwner: s.slug, branchName: String(b.branch) }, expectedHeadOid: String(b.parent),
    message: { headline: headline!.slice(0, 250), body: rest.join("\n").trim() },
    fileChanges: { additions: [{ path: String(b.path), contents: Buffer.from(String(b.content), "utf8").toString("base64") }] },
  };
  const r = await actor.mutate("CREATE_COMMIT", { input });
  const sha = r.body?.data?.createCommitOnBranch?.commit?.oid;
  if (r.status < 300 && !r.body?.errors?.length && sha) return { status: 200, json: { sha: String(sha) }, actor: actor.kind };
  const why = String((r.body?.errors ?? []).map((e: { message?: unknown }) => String(e?.message ?? "")).filter(Boolean).join("; ") || r.body?.message || `HTTP ${r.status}`);
  // A moved branch is the caller's 409 (read again and retry); anything else GitHub's refusal.
  // ignore: a failed read reads as none
  const tip = String((await ok(ctx, "GET", `/repos/${s.slug}/branches/${enc(String(b.branch))}`).catch(() => undefined))?.body?.commit?.sha ?? "");
  if (tip && tip !== b.parent) throw fail(409, `${s.slug} \`${b.branch}\` is at ${tip.slice(0, 12)}, not ${String(b.parent).slice(0, 12)}`);
  throw fail(502, `GitHub refused the commit on ${s.slug} \`${b.branch}\`: ${why.slice(0, 300)}`);
}

/** Scopes that cover `admin:org` (GitHub's OAuth tree, client.ts IMPLIES). */
const RUNNER_SCOPES = ["admin:org", "write:org", "manage_runners:org"];
/** A runner registration refused without a usable `X-Accepted-OAuth-Scopes` header (GitHub omits it on some 403s) is still a missing `admin:org` when the sign-in's own scopes say so. Only a known scope list can say a scope is absent: an empty one means unreadable, and that 403 stays a plain error, never a guessed need. */
const missingRunnerScope = (ctx: OpsContext) => {
  const scopes = ctx.access.scopes();
  return scopes.length > 0 && !RUNNER_SCOPES.some((s) => scopes.includes(s));
};

export async function answerOp(op: string, b: Body, ctx: OpsContext): Promise<Answer> {
  if (op === "runner_token") {
    if (!/^[\w.-]+$/.test(String(b.org ?? ""))) throw fail(400, `${String(b.org)} is not an org`);
    const path = `/orgs/${b.org}/actions/runners/registration-token`;
    // The client throws a 403 with a usable X-Accepted-OAuth-Scopes as a scope need; an unclassifiable 403 comes back as an answer and is still a missing runner permission when the sign-in's scopes lack admin:org; otherwise a plain error. runner_token asks no App permission (OPS): the owner's.
    const r = await (await ctx.access.actorFor({ org: String(b.org) }, "runner_token")).rest("POST", path);
    if (r.status >= 300) {
      if (r.status === 403 && missingRunnerScope(ctx)) throw Object.assign(fail(403, `GitHub needs the \`admin:org\` permission: reconnect GitHub on the board (Settings, Connections)`), { need: { cause: "scope", scope: "admin:org" } });
      throw fail(r.status === 409 ? 409 : 502, `GitHub POST ${path}: ${r.status} ${r.body?.message ?? ""}`.trim());
    }
    return { status: 200, json: { token: r.body?.token, expires_at: r.body?.expires_at }, actor: "owner" };
  }
  const s = slugOf(b.repo);
  // An agent job box's git credential: an installation token for this one repo, narrowed to contents and pull requests (each only where accepted), never the App's wider grants (no workflows, no issues). The App's token, never the owner's; the kernel asks only for repos an agent job may reach (jobtools.ts gitToken).
  if (op === "app_token") {
    const inst = await ctx.app?.installed(s.slug);
    if (!inst) throw fail(409, `the GitHub App isn't set up or isn't installed on ${s.slug}: set up the GitHub App (/setup/github-app) and install it there`);
    const permissions = Object.fromEntries(BOX_PERMISSIONS.filter((p) => inst.permissions[p] === "write" || inst.permissions[p] === "admin").map((p) => [p, "write"]));
    if (!permissions.contents) throw fail(409, `the GitHub App's installation on ${s.slug} hasn't accepted Contents write: accept the App's permissions on that installation`);
    return { status: 200, json: await ctx.app!.mint(inst.id, { repositories: [s.name], permissions }) };
  }
  if (op === "fetch") return bundleOf(ctx, s, String(b.ref));
  if (op === "head") {
    const ref = b.ref == null ? String((await ok(ctx, "GET", `/repos/${s.slug}`)).body?.default_branch ?? "") : String(b.ref);
    return { status: 200, json: { sha: String((await ok(ctx, "GET", `/repos/${s.slug}/branches/${enc(ref)}`)).body?.commit?.sha ?? "") } };
  }
  if (op === "read") return read(ctx, s, b);
  if (op === "comment") {
    const body = withFooter(String(b.body), String(b.module ?? "AidenHQ"));
    // Editing a comment: only one AidenHQ posted (the kernel records each new comment's ref).
    if (b.id && !(await ctx.ours(`github:${s.slug}#${Number(b.number)}/comment/${Number(b.id)}`))) throw fail(403, `comment ${String(b.id)} isn't one AidenHQ posted: it can't be edited`);
    const actor = await ctx.access.actorFor({ repo: s.slug }, "issue");
    // Only the actor's own comment is edited: one the other identity made (before a switch) stays, and this actor posts its own.
    const n = Number(b.number), patch = async (id: unknown) => (await authorIs(ctx, actor, s.slug, id)) ? actor.rest("PATCH", `/repos/${s.slug}/issues/comments/${id}`, { body }) : { status: 0, body: {} };
    // One post-or-edit at a time per PR, so two callers can't both find no comment and each create one.
    const key = `${s.slug}#${n}`;
    const run = (commentTails.get(key) ?? Promise.resolve()).then(async () => {
      // `once` (with a marker): a comment that already carries the marker is answered as it stands, never edited; this is how a status comment's retry after a lost answer finds what it made.
      if (b.once === true && b.marker && !b.id) {
        const had = await markedComment(ctx, actor, s.slug, n, String(b.marker));
        if (had) return had;
        const made = await actor.rest("POST", `/repos/${s.slug}/issues/${n}/comments`, { body });
        if (made.status >= 300) throw fail(made.status === 409 ? 409 : 502, `GitHub comment: ${made.status} ${made.body?.message ?? ""}`.trim());
        return made.body?.id;
      }
      let r = b.id ? await patch(b.id) : undefined;
      // No id, one whose comment is gone (with a marker), or another identity's (status 0): find this actor's own comment by `marker` (AidenHQ-posted per the kernel's records, text beginning with the marker) or post one.
      if (!r || r.status === 0 || (r.status === 404 && b.marker)) {
        const id = b.marker ? await markedComment(ctx, actor, s.slug, n, String(b.marker)) : undefined;
        r = id ? await patch(id) : await actor.rest("POST", `/repos/${s.slug}/issues/${n}/comments`, { body });
      }
      if (r.status >= 300) throw fail(r.status === 409 ? 409 : 502, `GitHub comment: ${r.status} ${r.body?.message ?? ""}`.trim());
      return r.body?.id;
    });
    commentTails.set(key, run.then(() => {}, () => {}));
    return { status: 200, json: { id: await run }, actor: actor.kind };
  }
  if (op === "commit") return commit(ctx, s, b);
  throw fail(404, `no such operation ${op}`);
}

const commentTails = new Map<string, Promise<void>>();

/** The box token's permissions, each asked only where the installation accepted it (contents is required); never more. */
const BOX_PERMISSIONS = ["contents", "pull_requests"];

async function authorIs(ctx: OpsContext, actor: Actor, slug: string, id: unknown): Promise<boolean> {
  const r = await ctx.access.rest("GET", `/repos/${slug}/issues/comments/${Number(id)}`);
  if (r.status === 404) return true; // gone: the PATCH answers it as it did
  if (r.status >= 300) throw fail(502, `GitHub GET comment ${Number(id)}: ${r.status}`);
  return String(r.body?.user?.login ?? "").toLowerCase() === (await actor.identity()).login.toLowerCase();
}

async function markedComment(ctx: OpsContext, actor: Actor, slug: string, number: number, marker: string): Promise<number | undefined> {
  const me = (await actor.identity()).login.toLowerCase();
  let found: number | undefined;
  for (let page = 1; page <= 10; page++) {
    const cs = (await ok(ctx, "GET", `/repos/${slug}/issues/${number}/comments?per_page=100&page=${page}`)).body;
    if (!Array.isArray(cs)) break;
    for (const c of cs) if (String(c?.body ?? "").startsWith(marker) && String(c?.user?.login ?? "").toLowerCase() === me && await ctx.ours(`github:${slug}#${number}/comment/${c.id}`)) found = Number(c.id);
    if (cs.length < 100) break;
  }
  return found;
}

export async function serveOps(req: IncomingMessage, res: ServerResponse, ctx: OpsContext): Promise<void> {
  const op = /^\/ops\/(fetch|head|read|comment|commit|runner_token|app_token)$/.exec(String(req.url ?? ""))?.[1];
  if (!op) throw fail(404, "no such operation");
  let raw = "";
  for await (const c of req) { raw += c; if (raw.length > 2_000_000) throw fail(413, "request too large"); }
  const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  // The token in an error (a git failure that echoed its environment, a GitHub message) never reaches the answer.
  const scrub = async (text: string) => { try { const t = await ctx.access.token(); return t ? text.split(t).join("***") : text; } catch { return text; } };
  try {
    const a = await answerOp(op, JSON.parse(raw || "{}"), ctx);
    if (a.stream) {
      res.writeHead(a.status, { "content-type": "application/octet-stream" });
      // ignore: a client that hangs up destroys the stream too
      await pipeline(a.stream, res).catch(() => {}); // a client that hangs up destroys the stream too
      return;
    }
    if (a.actor) res.setHeader("x-aidenhq-actor", a.actor);
    if (a.text !== undefined) res.writeHead(a.status, { "content-type": "text/plain; charset=utf-8" }).end(a.text);
    else send(a.status, a.json);
  } catch (e) {
    const err = e as { status?: number; message: string; need?: { cause: string } };
    const message = await scrub(err.message);
    // The App's own failure (broken, or refused by GitHub) is no sign-in need: a plain error, so the kernel never asks the owner to
    // reconnect for it.
    if (err.need?.cause === "app_broken" || err.need?.cause === "app_refused") send(err.need.cause === "app_refused" ? 403 : 502, { error: message });
    else if (err.need) send({ not_connected: 503, expired: 503, scope: 403, sso: 403, restricted: 403, unreachable: 404, rate_limited: 429 }[err.need.cause] ?? 502, { error: message, need: err.need });
    else send(err.status ?? 500, { error: message });
  }
}
