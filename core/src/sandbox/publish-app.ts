import { createHash } from "node:crypto";
import { z } from "zod";
import { refuse, type Refusal } from "../kinds/index.ts";
import { secretIn } from "../sources/index.ts";
import { SECRET_FILE, type AppFiles } from "./app-code.ts";
import type { CodeHost } from "./codehost.ts";
import { repoParts } from "./codehost.ts";
import type { GitCache } from "./git.ts";

// `code.publish_app`: an app's code from the owner's own Claude (propose_module's `app/` folder), ported from legacy's
// `github.publish_app`. One commit on a new `build/<12 hex>` branch of the app's own repository in the agents org, and a pull
// request into its default branch; earlier `build/` pull requests there are closed as superseded. With `base`, a change set on
// the head the proposer read; with `seed`, a new app: the repository (made by `github.repo_create` beforehand) holds only
// GitHub's README, and the app starter at that digest is committed first.
// The owner's alone: the board issues each call a ticket (`ownerTickets`), and `prepare` refuses a call with none, so no agent
// and no module's write reaches it. Every step is re-runnable, and the branch name is the content's, so a retry lands the
// same commit and the same pull request.

const LIMITS = { files: 1_000, file: 400_000, total: 4_000_000, title: 200, body: 8_000, path: 300 };
const SHA = /^[0-9a-f]{40}$/;
const APP_PATH = /^(?!.*(^|\/)\.{1,2}(\/|$))(?!\.git(\/|$))[\w.-]+(\/[\w.-]+)*$/;
/** A new repository's name: lowercase letters, digits and single hyphens, starting with a letter. */
const NEW_REPO_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const BRANCH = /^build\/[0-9a-f]{12}$/;
const TEXT = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;
const WORKFLOWS = /(^|\/)\.github\/workflows\//;
const WHO = { name: "AidenHQ", email: "aidenhq@users.noreply.github.com" };
const WINDOW_MS = 4 * 60_000;

export const PublishArgs = z
  .object({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    branch: z.string().regex(BRANCH),
    title: z.string().min(1).max(LIMITS.title),
    body: z.string().max(LIMITS.body),
    files: z.array(z.object({ path: z.string(), text: z.string() }).strict()).max(LIMITS.files),
    delete: z.array(z.string()).max(LIMITS.files).optional(),
    base: z.string().regex(SHA).optional(),
    seed: z.string().regex(SHA).optional(),
    // The branch the app deploys (its entry's `branch`): the repository's default branch must be it, or the app could never be built from what lands.
    deploy: z.string().min(1).max(255).optional(),
  })
  .strict();
export type PublishArgs = z.infer<typeof PublishArgs>;

/** The pull request side of the code host (GitHub's REST, as the App). */
export type PullApi = {
  /** Opens the pull request from the branch (the open one from this repository's own branch is the answer). */
  open(repo: string, o: { branch: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  /** Closes every older open `build/` pull request from this repository's own branches, each with a note naming `keep` (a newer one is another proposal's). */
  supersede(repo: string, keep: number): Promise<void>;
};

export type PublishDeps = {
  git: GitCache;
  codeHost: CodeHost;
  pulls: PullApi;
  agentsOrgs(): string[];
  productRepo(): string | undefined;
  instanceRepo(): string | undefined;
  /** The app starter and its digest, as the applied product holds them. */
  starter(): { seed: string; files: AppFiles } | Refusal;
};
type Scope = Pick<PublishDeps, "agentsOrgs" | "productRepo" | "instanceRepo">;

const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();

/** Where an app's code may go: a repository of the agents org with a new repository's name, never the product or instance repository or one on this server. */
export function repoRefusal(repo: string, d: Scope, o: { existing?: boolean } = {}): Refusal | undefined {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return refuse("bad_proposal", `${repo.slice(0, 100)} is not a repository's owner/name`);
  const [owner = "", name = ""] = repo.split("/");
  const orgs = d.agentsOrgs();
  if (!orgs.some((o) => same(o, owner))) return refuse("outside_publish_app", `${repo.slice(0, 100)} is outside the agents org (${orgs.join(", ") || "none set"}): an app's code goes to a repo there`);
  if (same(repo, d.productRepo()) || same(repo, d.instanceRepo())) return refuse("core_repo_publish", `${repo} is the product or instance repo`);
  if (same(owner, "local")) return refuse("local_publish", `${repo} is on this server: an app's repo is on GitHub`);
  if (!o.existing && (name.length > 63 || !NEW_REPO_NAME.test(name))) return refuse("new_repo_name", `\`${name}\` isn't an app repository's name: lowercase letters, digits and single hyphens, starting with a letter, 63 at most`);
  return undefined;
}

/** Legacy's refusals and bounds on an app's code, in its words; undefined when it may be filed. */
export function publishRefusal(a: PublishArgs, d: Scope): Refusal | undefined {
  // The name a new repository must have is asked of a new app only; an existing one is judged by its scope.
  const bad = repoRefusal(a.repo, d, { existing: a.base !== undefined });
  if (bad) return bad;
  if (!a.base === !a.seed) return refuse("bad_proposal", "an app's code names either base (an existing app) or seed (a new one)");
  const path = (p: string) => {
    if (p.includes("\\") || p.length > LIMITS.path || !APP_PATH.test(p)) return `app/${p.slice(0, 120)}: not a file path of a repository (a relative path of plain names; no .git, no .. segments)`;
    // What a download never carries: a credential's name, and a name that holds one.
    // A name that holds a credential is not quoted back.
    if (secretIn(p)) return "a file name holds what looks like a credential: it is never proposed";
    if (SECRET_FILE.test(p)) return `app/${p.slice(0, 120)}: a file that holds secrets is never proposed`;
    return undefined;
  };
  let total = 0;
  const seen = new Set<string>();
  for (const f of a.files) {
    const why = path(f.path);
    if (why) return refuse("bad_proposal", why);
    if (seen.has(f.path)) return refuse("bad_proposal", `app/${f.path}: sent twice`);
    seen.add(f.path);
    if (!TEXT.test(f.text)) return refuse("bad_proposal", `app/${f.path}: text only`);
    if (f.text.length > LIMITS.file) return refuse("bad_proposal", `app/${f.path}: over ${LIMITS.file} characters`);
    if (secretIn(f.text)) return refuse("bad_proposal", `app/${f.path}: holds what looks like a credential`);
    total += f.text.length;
  }
  if (total > LIMITS.total) return refuse("bad_proposal", `app/: ${total} characters in all, over ${LIMITS.total}`);
  for (const p of a.delete ?? []) {
    const why = path(p);
    if (why) return refuse("bad_proposal", why);
  }
  return undefined;
}

/** What the board issues for each app publication it files, and `prepare` spends: the owner's own action, not a task's or a module's, and not a replay. */
export function ownerTickets(max = 500) {
  const issued = new Set<string>();
  const key = (raw: unknown) => createHash("sha256").update(JSON.stringify(raw)).digest("hex");
  return {
    issue(raw: unknown) {
      const k = key(raw);
      issued.delete(k);
      issued.add(k);
      for (const old of issued) {
        if (issued.size <= max) break;
        issued.delete(old);
      }
    },
    /** Whether a ticket is held for exactly these arguments; it is spent by the asking, so a replay of the same write finds none. */
    take(raw: unknown): boolean {
      return issued.delete(key(raw));
    },
  };
}
export type OwnerTickets = ReturnType<typeof ownerTickets>;

export function publishApp(d: PublishDeps & { tickets: OwnerTickets }) {
  const edits = (a: PublishArgs): Record<string, string | null> => ({ ...Object.fromEntries((a.delete ?? []).filter((p) => !a.files.some((f) => f.path === p)).map((p) => [p, null])), ...Object.fromEntries(a.files.map((f) => [f.path, f.text])) });
  /** A push that changes a workflow file needs the App's workflows permission; any other does not. */
  const tokenFor = async (repo: string, paths: string[]) => (await d.codeHost.token(repo, paths.some((p) => WORKFLOWS.test(p)) ? "workflows" : "write")).token;
  type Landed = { ok: true } | { unknown: string } | { failed: string };
  /** Pushes `sha` onto `branch` where it stands at `expected`: landed, refused, or unknown when only a lost answer says otherwise (the remote is read back). */
  async function land(repo: string, sha: string, branch: string, token: string, expected: string | null): Promise<Landed> {
    const out = await d.git.push(repo, sha, branch, token, expected, Date.now() + WINDOW_MS);
    if (out === "pushed") return { ok: true };
    if ("refused" in out) return { failed: out.refused };
    if ("rejected" in out) return { failed: out.rejected };
    return (await d.git.remoteTip(repo, branch).catch(() => null)) === sha ? { ok: true } : { unknown: out.lost };
  }

  /** The commit the change set lands on: the head the proposer read, or the repository's README seeded with the starter. */
  async function baseOf(a: PublishArgs, head: string, def: string): Promise<string | Refusal | { unknown: string }> {
    if (a.base) return head === a.base ? head : refuse("base_moved", `${a.repo}'s ${def} moved since the proposal read it (${head.slice(0, 12)}, not ${a.base.slice(0, 12)}): download it again with build_kit and propose against the new head`);
    const s = d.starter();
    if ("kind" in s) return s;
    if (s.seed !== a.seed) return refuse("base_moved", `the app starter changed since the proposal read it (${s.seed.slice(0, 12)}, not ${String(a.seed).slice(0, 12)}): download it again with build_kit`);
    const entries = (await d.git.tree(a.repo, head, "", 1_000_000)) ?? [];
    const parent = await d.git.resolve(a.repo, `${head}^`);
    const grandparent = parent ? await d.git.resolve(a.repo, `${parent}^`) : undefined;
    // A retry: the starter on top of GitHub's single README commit, and nothing else.
    const seeded = parent !== undefined && grandparent === undefined && entries.length === s.files.size + (s.files.has("README.md") ? 0 : 1) && (await Promise.all([...s.files].map(async ([p, t]) => (await d.git.readFile(a.repo, head, p))?.toString("utf8") === t))).every(Boolean);
    if (seeded) return head;
    // Only a repository that is GitHub's README alone, one commit, takes the seed.
    if (parent !== undefined || entries.length !== 1 || entries[0]?.path !== "README.md") return refuse("repo_has_work", `${a.repo} already has work on ${def}: read it with build_kit (module) and propose against its head (app_base)`);
    const seed = await d.git.commitEdits(a.repo, head, Object.fromEntries(s.files), "chore: start from the app starter\n\nWritten by the code host when it created this repository; no agent wrote it.\n", WHO);
    const landed = await land(a.repo, seed, def, await tokenFor(a.repo, [...s.files.keys()]), head);
    if ("ok" in landed) return seed;
    return "unknown" in landed ? landed : refuse("seed_failed", `the starter could not be pushed to ${a.repo}'s ${def}: ${landed.failed}`);
  }

  return {
    /** Checked before anything is written: the owner's own (a ticket the board issued), within legacy's bounds. */
    async prepare(ref: unknown, raw: unknown): Promise<{ args: PublishArgs } | Refusal> {
      if (ref || !d.tickets.take(raw)) return refuse("not_allowed", "an app's code is proposed by the owner's own Claude, through propose_module");
      const a = PublishArgs.safeParse(raw);
      if (!a.success) return refuse("bad_args", "pass { repo, branch, title, body, files, base | seed }");
      const bad = publishRefusal(a.data, d);
      if (bad) return bad;
      try {
        if (!(await d.codeHost.reach(a.data.repo, { fresh: true }))) return refuse("no_repo", `the GitHub App is not installed on ${a.data.repo}, or it does not exist: create it and install the App on it, then propose again`);
      } catch (e) {
        return refuse("publish_unavailable", `nothing was written: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
      }
      return { args: a.data };
    },
    /** Lands the change set and opens its pull request. A failure before the push is definite; every step may be asked again. */
    async execute(a: PublishArgs): Promise<{ outcome: "delivered"; result: unknown } | { outcome: "failed"; error: string } | { outcome: "unknown"; why: string }> {
      const bad = publishRefusal(a, d);
      if (bad) return { outcome: "failed", error: bad.why };
      let commit: string;
      let def: string;
      try {
        const got = await d.git.fetch(a.repo);
        def = got.defaultBranch;
        if (a.deploy !== undefined && a.deploy !== def) return { outcome: "failed", error: `${a.repo}'s default branch is ${def}, but the app deploys ${a.deploy}: set \`branch: ${def}\` in its entry in the module (or make ${a.deploy} the repository's default branch), then propose again` };
        const base = await baseOf(a, got.head, def);
        if (typeof base !== "string") return "unknown" in base ? { outcome: "unknown", why: `the starter's push to ${a.repo} had no answer: ${base.unknown}` } : { outcome: "failed", error: base.why };
        const changed = edits(a);
        if (!Object.keys(changed).length) return { outcome: "delivered", result: { repo: a.repo, note: `${a.repo} holds the app starter on ${def}; nothing of the app's own was proposed yet.` } };
        commit = await d.git.commitEdits(a.repo, base, changed, `${a.title}\n\nProposed by the owner's own Claude (propose_module).\n`, WHO);
        const tip = await d.git.remoteTip(a.repo, a.branch);
        // The branch already holds this commit, or work a maintainer added on top of it: left as it is. Anything else on it is not ours to replace.
        const held = tip !== null && tip !== commit;
        if (held && !(await d.git.descends(a.repo, commit, tip))) return { outcome: "failed", error: `the branch ${a.branch} of ${a.repo} already holds other work: delete it or change the proposal` };
        if (tip === null) {
          const landed = await land(a.repo, commit, a.branch, await tokenFor(a.repo, Object.keys(changed)), null);
          if ("failed" in landed) return { outcome: "failed", error: `the branch ${a.branch} could not be pushed to ${a.repo}: ${landed.failed}` };
          if ("unknown" in landed) return { outcome: "unknown", why: `the branch ${a.branch} may or may not be on ${a.repo}: ${landed.unknown}` };
        }
      } catch (e) {
        return { outcome: "failed", error: `nothing was published: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}` };
      }
      try {
        const pr = await d.pulls.open(a.repo, { branch: a.branch, base: def, title: a.title, body: a.body });
        // An earlier proposal's open pull request on this repository is superseded by this one; one that can't be closed doesn't undo it.
        await d.pulls.supersede(a.repo, pr.number).catch(() => undefined);
        return { outcome: "delivered", result: { repo: a.repo, branch: a.branch, commit, number: pr.number, url: pr.url } };
      } catch (e) {
        // The branch stands; the owner's Claude proposes again and the pull request opens.
        return { outcome: "unknown", why: `the branch ${a.branch} is pushed, but its pull request could not be opened: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}` };
      }
    },
    /** Delivered once a pull request into this repository is open from the branch. */
    async status(a: PublishArgs): Promise<{ state: "delivered"; result: unknown } | "unknown"> {
      const open = (await d.codeHost.openPulls(a.repo, a.branch).catch(() => [])).filter((p) => same(p.repo, a.repo));
      return open.length ? { state: "delivered", result: { repo: a.repo, branch: a.branch, number: open[0]?.number } } : "unknown";
    },
  };
}

const Pull = z.looseObject({ number: z.number().int(), html_url: z.string().optional(), head: z.looseObject({ ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullable() }), base: z.looseObject({ ref: z.string() }) });
const Problem = z.looseObject({ message: z.string().optional() });

// The pull request side over GitHub's REST, as the App (its token narrowed to the repository): a pull request is opened, earlier
// `build/` ones closed. The same token path as a push (`codeHost.token`), never a second one.
export function githubPulls(d: { codeHost: Pick<CodeHost, "token">; fetchImpl?: typeof fetch; api?: string }): PullApi {
  const f = d.fetchImpl ?? fetch;
  const api = d.api ?? "https://api.github.com";
  const call = async (repo: string, method: string, path: string, body?: unknown): Promise<unknown> => {
    const [owner, name] = repoParts(repo);
    const { token } = await d.codeHost.token(repo, "pulls_write");
    const res = await f(`${api}/repos/${owner}/${name}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const json: unknown = await res.json().catch(() => undefined);
    if (res.status >= 300) {
      const why = Problem.safeParse(json).data?.message;
      throw new Error(`GitHub ${method} ${path} said ${res.status}${why ? `: ${why.slice(0, 200)}` : ""}`);
    }
    return json;
  };
  /** The repository's own open pull requests (a fork's from a same-named branch is someone else's), every page. */
  const ours = async (repo: string, query = ""): Promise<z.infer<typeof Pull>[]> => {
    const out: z.infer<typeof Pull>[] = [];
    for (let page = 1; page <= 10; page++) {
      const got = z.array(Pull).parse(await call(repo, "GET", `/pulls?state=open&per_page=100&page=${page}${query}`));
      out.push(...got.filter((p) => p.head.repo?.full_name.toLowerCase() === repo.toLowerCase()));
      if (got.length < 100) break;
    }
    return out;
  };
  return {
    async open(repo, o) {
      const [owner, name] = repoParts(repo);
      const had = (await ours(repo, `&head=${encodeURIComponent(`${owner}:${o.branch}`)}`)).find((p) => p.head.ref === o.branch && p.base.ref === o.base);
      const pr = had ?? Pull.parse(await call(repo, "POST", "/pulls", { title: o.title, body: o.body, head: o.branch, base: o.base }));
      return { number: pr.number, url: pr.html_url ?? `https://github.com/${owner}/${name}/pull/${pr.number}` };
    },
    async supersede(repo, keep) {
      for (const old of (await ours(repo)).filter((p) => BRANCH.test(p.head.ref) && p.number < keep)) {
        await call(repo, "POST", `/issues/${old.number}/comments`, { body: `superseded by #${keep}` }).catch(() => undefined);
        await call(repo, "PATCH", `/pulls/${old.number}`, { state: "closed" }).catch(() => undefined);
      }
    },
  };
}
