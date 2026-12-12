import { createHash } from "node:crypto";
import { z } from "zod";
import { errText, isRepo, refuse, Repo, secretIn, type Refusal } from "../kinds/index.ts";
import { SECRET_FILE, type AppFiles } from "./app-code.ts";
import type { Access, CodeHost } from "./codehost.ts";
import { repoParts } from "./codehost.ts";
import { AIDENHQ_COMMITTER, type GitCache } from "./git.ts";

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
const SEED_MESSAGE = "chore: start from the app starter\n\nWritten by the code host when it created this repository; no agent wrote it.\n";
const WINDOW_MS = 4 * 60_000;

export const PublishArgs = z
  .object({
    repo: Repo,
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
  /** The number of this repository's own open pull request from the branch, as the publication's credential reads it (the App's, else the owner's sign-in), or none. */
  find(repo: string, branch: string): Promise<number | undefined>;
  /** Closes every older open `build/` pull request from this repository's own branches, each with a note naming `keep` (a newer one is another proposal's). */
  supersede(repo: string, keep: number): Promise<void>;
  /** Whether `branch` must hold signed commits (a ruleset's `required_signatures`, or classic protection's setting); throws when GitHub does not say, never a guess. */
  requiresSignatures(repo: string, branch: string): Promise<boolean>;
  /** One commit on `branch` made by GitHub (createCommitOnBranch), which signs it: `files` added on `expected`, the branch's head. `unanswered`: no definite answer. */
  commitOnBranch(repo: string, o: { branch: string; expected: string; message: string; files: Record<string, string>; workflows: boolean }): Promise<{ sha: string; tree: string } | { refused: string } | { unanswered: string }>;
};

export type PublishDeps = {
  git: GitCache;
  codeHost: CodeHost;
  pulls: PullApi;
  agentsOrgs(): string[];
  productRepo(): string | undefined;
  instanceRepo(): string | undefined;
  /** Told the branch before its pull request opens, so the code host knows a PR from it is the install's own (what Ship adopts), and the PR's number (and head) once it is open; throws when it could not record it. */
  published(repo: string, branch: string, opened?: { number: number; head?: string }): Promise<void>;
  /** The app starter and its digest, as the applied product holds them. */
  starter(): { seed: string; files: AppFiles } | Refusal;
};
type Scope = Pick<PublishDeps, "agentsOrgs" | "productRepo" | "instanceRepo">;

const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();

/** Where an app's code may go: a repository of the agents org with a new repository's name, never the product or instance repository or one on this server. */
export function repoRefusal(repo: string, d: Scope, o: { existing?: boolean } = {}): Refusal | undefined {
  if (!isRepo(repo)) return refuse("bad_proposal", `${repo.slice(0, 100)} is not a repository's owner/name`);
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
  /** A push that changes a workflow file needs the App's workflows permission; any other does not. The App's credential where it is installed, else the owner's own sign-in (legacy's actor for a publication). */
  const tokenFor = async (repo: string, paths: string[]) => (await d.codeHost.as(repo, paths.some((p) => WORKFLOWS.test(p)) ? "workflows" : "write")).token;
  type Landed = { ok: true } | { unknown: string } | { failed: string; signatures?: true };
  /** Pushes `sha` onto `branch` where it stands at `expected`: landed, refused, or unknown when only a lost answer says otherwise (the remote is read back). */
  async function land(repo: string, sha: string, branch: string, token: string, expected: string | null): Promise<Landed> {
    const out = await d.git.push(repo, sha, branch, token, expected, Date.now() + WINDOW_MS);
    if (out === "pushed") return { ok: true };
    if ("refused" in out) return { failed: out.refused };
    if ("rejected" in out) return { failed: out.rejected, ...(out.signatures ? { signatures: true as const } : {}) };
    return (await d.git.remoteTip(repo, branch).catch(() => null)) === sha ? { ok: true } : { unknown: out.lost };
  }

  /** Whether `head` is the starter on top of GitHub's single README commit, and nothing else (the seed, as the code host made it or as GitHub signed it). */
  async function seeded(repo: string, head: string, files: Map<string, string>): Promise<boolean> {
    const entries = (await d.git.tree(repo, head, "", 1_000_000)) ?? [];
    const parent = await d.git.resolve(repo, `${head}^`);
    const grandparent = parent ? await d.git.resolve(repo, `${parent}^`) : undefined;
    return parent !== undefined && grandparent === undefined && entries.length === files.size + (files.has("README.md") ? 0 : 1) && (await Promise.all([...files].map(async ([p, t]) => (await d.git.readFile(repo, head, p))?.toString("utf8") === t))).every(Boolean);
  }

  /** The seed as GitHub's own signed commit on the README (legacy's signed seed): its tree must be the one git built, and its commit is what the change set builds on. */
  async function signedSeed(a: PublishArgs, head: string, def: string, seed: string, files: Map<string, string>): Promise<string | Refusal | { unknown: string }> {
    const made = await d.pulls.commitOnBranch(a.repo, { branch: def, expected: head, message: SEED_MESSAGE, files: Object.fromEntries(files), workflows: [...files.keys()].some((p) => WORKFLOWS.test(p)) });
    if ("refused" in made) return refuse("seed_failed", `the starter could not be written to ${a.repo}'s ${def}, whose rules require signed commits: ${made.refused}`);
    if ("unanswered" in made) {
      // A lost answer: the starter may have landed. Read the branch back before saying it did not.
      const tip = (await d.git.fetch(a.repo).catch(() => undefined))?.head;
      return tip && (await seeded(a.repo, tip, files)) ? tip : { unknown: made.unanswered };
    }
    if (made.tree !== (await d.git.treeOf(a.repo, seed))) return refuse("seed_failed", `GitHub's signed commit on ${a.repo}'s ${def} holds tree ${made.tree.slice(0, 12)}, not the starter's: nothing was built on it`);
    // GitHub's commit is the one the change set builds on; its objects come into the cache first.
    await d.git.fetch(a.repo, made.sha);
    return made.sha;
  }

  /** The commit the change set lands on: the head the proposer read, or the repository's README seeded with the starter. */
  async function baseOf(a: PublishArgs, head: string, def: string): Promise<string | Refusal | { unknown: string }> {
    if (a.base) return head === a.base ? head : refuse("base_moved", `${a.repo}'s ${def} moved since the proposal read it (${head.slice(0, 12)}, not ${a.base.slice(0, 12)}): download it again with build_kit and propose against the new head`);
    const s = d.starter();
    if ("kind" in s) return s;
    if (s.seed !== a.seed) return refuse("base_moved", `the app starter changed since the proposal read it (${s.seed.slice(0, 12)}, not ${String(a.seed).slice(0, 12)}): download it again with build_kit`);
    // A retry: the starter on top of GitHub's single README commit, and nothing else.
    if (await seeded(a.repo, head, s.files)) return head;
    const entries = (await d.git.tree(a.repo, head, "", 1_000_000)) ?? [];
    const parent = await d.git.resolve(a.repo, `${head}^`);
    // Only a repository that is GitHub's README alone, one commit, takes the seed.
    if (parent !== undefined || entries.length !== 1 || entries[0]?.path !== "README.md") return refuse("repo_has_work", `${a.repo} already has work on ${def}: read it with build_kit (module) and propose against its head (app_base)`);
    const seed = await d.git.commitEdits(a.repo, head, Object.fromEntries(s.files), SEED_MESSAGE, AIDENHQ_COMMITTER);
    // A default branch whose rules require signed commits takes the starter as GitHub's own commit on the README.
    if (await d.pulls.requiresSignatures(a.repo, def)) return signedSeed(a, head, def, seed, s.files);
    const landed = await land(a.repo, seed, def, await tokenFor(a.repo, [...s.files.keys()]), head);
    if ("ok" in landed) return seed;
    // A rule nothing could read beforehand (classic protection, without administration) is GitHub's own answer to the unsigned push: the signed way then.
    if ("failed" in landed && landed.signatures) return signedSeed(a, head, def, seed, s.files);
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
        if (!(await d.codeHost.reachable(a.data.repo, { fresh: true, write: true }))) return refuse("no_repo", `neither the GitHub App nor GitHub's own sign-in can push to ${a.data.repo}, or it does not exist: create it and install the App on it (or connect GitHub), then propose again`);
      } catch (e) {
        return refuse("publish_unavailable", `nothing was written: ${errText(e).slice(0, 300)}`);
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
        commit = await d.git.commitEdits(a.repo, base, changed, `${a.title}\n\nProposed by the owner's own Claude (propose_module).\n`, AIDENHQ_COMMITTER);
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
        return { outcome: "failed", error: `nothing was published: ${errText(e).slice(0, 300)}` };
      }
      try {
        // Recorded before the pull request exists: no event for it can reach Ship ahead of its record, and a retry records again.
        await d.published(a.repo, a.branch);
        const pr = await d.pulls.open(a.repo, { branch: a.branch, base: def, title: a.title, body: a.body });
        // Confirmed: the number is what makes it the install's own, and Ship is told at once. A failure leaves the pull request open and the branch recorded: the retry confirms it.
        await d.published(a.repo, a.branch, { number: pr.number, head: commit });
        // An earlier proposal's open pull request on this repository is superseded by this one; one that can't be closed doesn't undo it.
        await d.pulls.supersede(a.repo, pr.number).catch(() => undefined);
        return { outcome: "delivered", result: { repo: a.repo, branch: a.branch, commit, number: pr.number, url: pr.url } };
      } catch (e) {
        // The branch stands; the owner's Claude proposes again and the pull request opens (or is recorded).
        return { outcome: "unknown", why: `the branch ${a.branch} is pushed, but its pull request could not be opened and recorded: ${errText(e).slice(0, 200)}` };
      }
    },
    /** Delivered once a pull request into this repository is open from the branch. */
    async status(a: PublishArgs): Promise<{ state: "delivered"; result: unknown } | "unknown"> {
      const number = await d.pulls.find(a.repo, a.branch).catch(() => undefined);
      if (number === undefined) return "unknown";
      // An open pull request whose number was never recorded (a lost answer after it opened) is recorded now.
      return (await d.published(a.repo, a.branch, { number }).then(() => true, () => false)) ? { state: "delivered", result: { repo: a.repo, branch: a.branch, number } } : "unknown";
    },
  };
}

const Pull = z.looseObject({ number: z.number().int(), html_url: z.string().optional(), head: z.looseObject({ ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullable() }), base: z.looseObject({ ref: z.string() }) });
const Problem = z.looseObject({ message: z.string().optional() });
const CREATE_COMMIT = "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid tree { oid } } } }";
const Commit = z.looseObject({ data: z.looseObject({ createCommitOnBranch: z.looseObject({ commit: z.looseObject({ oid: z.string(), tree: z.looseObject({ oid: z.string() }) }) }).nullish() }).nullish(), errors: z.array(z.looseObject({ message: z.string().optional() })).optional() });

/** `code.publish_app`'s handler: the owner's own, so its write has no task; refused on an install with no GitHub code host. */
export function publishAppHandler(publish: ReturnType<typeof publishApp> | undefined) {
  const unwired = "app code can't be published on this install (no GitHub code host)";
  return {
    args: PublishArgs,
    task: false,
    prepare: async (ref: unknown, c: { args: unknown }) => (publish ? publish.prepare(ref, c.args) : refuse("not_wired", unwired)),
    send: async (_w: unknown, a: PublishArgs) => (publish ? publish.execute(a) : { outcome: "failed" as const, error: unwired }),
    status: async (_w: unknown, a: PublishArgs) => (publish ? publish.status(a) : ("unknown" as const)),
  };
}

// The pull request side over GitHub's REST, as the App (its token narrowed to the repository): a pull request is opened, earlier
// `build/` ones closed. The same token path as a push (`codeHost.token`), never a second one.
export function githubPulls(d: { codeHost: Pick<CodeHost, "as">; fetchImpl?: typeof fetch; api?: string }): PullApi {
  const f = d.fetchImpl ?? fetch;
  const api = d.api ?? "https://api.github.com";
  // The repository's credential as the install's own (`codeHost.as`: the App where installed, else the owner's sign-in); `owner` reads as the sign-in first.
  const send = async (repo: string, method: string, path: string, o: { access: Access; body?: unknown; owner?: boolean; to?: string }): Promise<{ status: number; json: unknown }> => {
    const { token } = await d.codeHost.as(repo, o.access, o.owner ? { owner: true } : {});
    const res = await f(`${api}${o.to ?? `/repos/${repoParts(repo).join("/")}`}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq", ...(o.body ? { "content-type": "application/json" } : {}) },
      ...(o.body ? { body: JSON.stringify(o.body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  };
  const call = async (repo: string, method: string, path: string, body?: unknown, access: Access = "pulls_write"): Promise<unknown> => {
    const { status, json } = await send(repo, method, path, { access, ...(body ? { body } : {}) });
    if (status >= 300) {
      const why = Problem.safeParse(json).data?.message;
      throw new Error(`GitHub ${method} ${path} said ${status}${why ? `: ${why.slice(0, 200)}` : ""}`);
    }
    return json;
  };
  /** The repository's own open pull requests (a fork's from a same-named branch is someone else's), every page. */
  const ours = async (repo: string, query = "", access: Access = "pulls_write"): Promise<z.infer<typeof Pull>[]> => {
    const out: z.infer<typeof Pull>[] = [];
    for (let page = 1; page <= 10; page++) {
      const got = z.array(Pull).parse(await call(repo, "GET", `/pulls?state=open&per_page=100&page=${page}${query}`, undefined, access));
      out.push(...got.filter((p) => p.head.repo?.full_name.toLowerCase() === repo.toLowerCase()));
      if (got.length < 100) break;
    }
    return out;
  };
  return {
    async find(repo, branch) {
      const [owner] = repoParts(repo);
      // A read: the App with pull request read permission alone proves it too.
      return (await ours(repo, `&head=${encodeURIComponent(`${owner}:${branch}`)}`, "pulls")).find((p) => p.head.ref === branch)?.number;
    },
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
    },    // Two mechanisms can require signed commits, and the owner's sign-in can bypass classic protection: both are read. A branch's
    // rulesets (patterns, so a branch not yet created has its rules) and classic protection's own setting; an unanswered read refuses.
    async requiresSignatures(repo, branch) {
      const planLimited = (r: { status: number; json: unknown }) => r.status === 403 && /upgrade to github pro|make this repository public/i.test(Problem.safeParse(r.json).data?.message ?? "");
      const unsaid = (what: string, r: { status: number; json: unknown }) => new Error(`GitHub didn't say whether ${repo}'s ${branch} requires signed commits (its ${what} read: ${r.status} ${Problem.safeParse(r.json).data?.message ?? ""})`.trim());
      const rules = await send(repo, "GET", `/rules/branches/${branch.split("/").map(encodeURIComponent).join("/")}?per_page=100`, { access: "read" });
      // A private repository on a plan without rulesets: no ruleset can apply to it.
      if (!planLimited(rules)) {
        const list = z.array(z.looseObject({ type: z.string().optional() })).safeParse(rules.json);
        if (rules.status >= 300 || !list.success) throw unsaid("rules", rules);
        if (list.data.some((x) => x.type === "required_signatures")) return true;
      }
      // Classic protection needs administration, which the App's installation does not ask for: the owner's sign-in reads it. A 404 is an
      // unprotected branch; where nothing can read it (no sign-in), the push itself is GitHub's own answer.
      const classic = await send(repo, "GET", `/branches/${encodeURIComponent(branch)}/protection/required_signatures`, { access: "read", owner: true });
      if (classic.status === 404 || planLimited(classic)) return false;
      const on = z.looseObject({ enabled: z.boolean() }).safeParse(classic.json);
      if (on.success) return on.data.enabled;
      // A refusal for want of administration says nothing of the rule (GitHub's own answer to an unsigned push does); a rate limit says nothing at all.
      if (classic.status === 403 && !/rate limit|abuse/i.test(Problem.safeParse(classic.json).data?.message ?? "")) return false;
      throw unsaid("branch protection", classic);
    },
    async commitOnBranch(repo, o) {
      const lines = o.message.split("\n");
      const input = {
        branch: { repositoryNameWithOwner: repo, branchName: o.branch },
        expectedHeadOid: o.expected,
        message: { headline: (lines[0] ?? "Update").slice(0, 250), body: lines.slice(1).join("\n").trim() },
        fileChanges: { additions: Object.entries(o.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, text]) => ({ path, contents: Buffer.from(text).toString("base64") })) },
      };
      let r: { status: number; json: unknown };
      try {
        r = await send(repo, "POST", "/graphql", { access: o.workflows ? "workflows" : "write", to: "", body: { query: CREATE_COMMIT, variables: { input } } });
      } catch (e) {
        return { unanswered: errText(e).slice(0, 200) };
      }
      const got = Commit.safeParse(r.json);
      const made = got.success ? got.data.data?.createCommitOnBranch?.commit : undefined;
      const errors = got.success ? (got.data.errors ?? []) : [];
      if (r.status < 300 && made && !errors.length) return { sha: made.oid, tree: made.tree.oid };
      const why = errors.map((e) => e.message ?? "").filter(Boolean).join("; ") || Problem.safeParse(r.json).data?.message || `HTTP ${r.status}`;
      // A 5xx, a rate limit, or an answer with neither a commit nor an error says nothing about what GitHub did.
      if (r.status >= 500 || r.status === 429 || /rate limit/i.test(why) || (r.status < 300 && !errors.length)) return { unanswered: why.slice(0, 200) };
      return { refused: why.slice(0, 300) };
    },
  };
}
