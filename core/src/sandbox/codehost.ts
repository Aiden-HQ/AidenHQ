import { createHash, createSign } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { pushReason } from "./push-refusal.ts";

// Where a session's repos come from: the install's GitHub App (the kernel's own mint), or the bare repos of org `local` for installs without GitHub. Bundles and
// pushes are made here, never in a box; a box's `gh` is handed only a read token (`pulls`), per call, by the kernel's `/sandbox/git-token`.
export type CodeHost = {
  defaultBranch(repo: string): Promise<string>;
  token(repo: string, access: Access): Promise<{ token: string; expiresAt: Date }>;
  remote(repo: string): string;
  // The open pull requests whose head is this branch of the repo, each with the repository it targets (any repo of the
  // fork network: a number is unique only there); none for org `local`.
  openPulls(repo: string, branch: string): Promise<OpenPull[]>;
  /**
   * The install's own credential for `access` on `repo`, for the kernel's git and API calls: the App where it
   * is installed with the permissions the request needs, else the owner's own GitHub sign-in, else, for a read, none (a public repository
   * needs no credential). Never handed to a box: the box paths use `token`, the App's alone.
   */
  // `owner`: the owner's sign-in first, for a read the App's installation cannot make (a branch's classic protection needs administration).
  as(repo: string, access: Access, o?: { owner?: boolean }): Promise<{ token: string; as: "app" | "owner" | "anonymous" }>;
  /** Whether the install can reach `repo` as itself: the App is installed, or the owner's sign-in sees it (with `write`, may push to it). */
  reachable(repo: string, o?: { fresh?: boolean; write?: boolean }): Promise<boolean>;
  /** Whether `repo` is publicly readable (unauthenticated on GitHub): public, not-public (private or missing), or unknown when the lookup is inconclusive. */
  visibility(repo: string): Promise<RepoVisibility>;
  /**
   * One commit GitHub makes and signs on `branch` as the owner's own sign-in, never the App (`createCommitOnBranch`, which takes
   * no author: the token's account is it): `files` written and `deletions` removed on `expected`, the branch's tip. `create`: the
   * branch does not exist yet and is first made at `expected`. No sign-in refuses before anything is sent; `unanswered`: no
   * definite answer. Only a host that can sign as the owner has it.
   */
  ownerCommit?(repo: string, c: OwnerCommit): Promise<{ sha: string } | { refused: string } | { unanswered: string }>;
};
export type RepoVisibility = "public" | "not-public" | "unknown";
type OwnerCommit = { branch: string; expected: string; create: boolean; message: string; files: Record<string, Buffer>; deletions: string[] };
// The one way a caller asks for a credential: an access kind, mapped here to the installation token's `permissions` (the
// local arm needs none). A new caller (the GitHub add-on's issue, PR and actions writes) adds its kind to this map; there
// is no second token path. `workflows`: a push that changes `.github/workflows/` (GitHub refuses it with contents alone);
// `pulls`: reading PRs; `pulls_write`: opening and closing them.
export type OpenPull = { number: number; repo: string };
export type Access = "read" | "write" | "workflows" | "pulls" | "pulls_write";
const PERMISSIONS: Record<Access, Record<string, "read" | "write">> = {
  read: { contents: "read" },
  write: { contents: "write" },
  workflows: { contents: "write", workflows: "write" },
  pulls: { contents: "read", pull_requests: "read" },
  // An app's pull request from the owner's Claude (publish-app.ts): opened and the earlier ones closed.
  pulls_write: { contents: "read", pull_requests: "write" },
};

// `owner/repo`, each part a name GitHub accepts: no `..`, no leading dash or dot.
const PART = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
export function repoParts(repo: string): [string, string] {
  const [owner, name, ...rest] = repo.split("/");
  if (rest.length || !owner || !name || !PART.test(owner) || !PART.test(name) || name.endsWith(".git")) throw new Error(`not a repository: ${repo.slice(0, 200)}`);
  return [owner, name];
}

const API = "https://api.github.com";
const OWNER_COMMIT = "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";
const OwnerCommitAnswer = z.looseObject({ data: z.looseObject({ createCommitOnBranch: z.looseObject({ commit: z.looseObject({ oid: z.string() }).nullish() }).nullish() }).nullish(), errors: z.array(z.looseObject({ message: z.string().optional() })).optional() });
const LOOKUP_MS = 10 * 60_000;
// A "not there" answer (no installation, or a sign-in that can't see or push) is kept only this long: an owner who installs the App or
// gets access is served within it.
const MISS_MS = 60_000;
/** How long a refused write is remembered: an owner who grants the permission in GitHub is served within it. */
const REFUSAL_MS = 15 * 60_000;
// A cached installation token is used until this long before GitHub expires it.
const TOKEN_SLACK_MS = 5 * 60_000;
/** A private key whose line breaks a single-line paste box took out (`-----BEGIN … KEY----- MIIE… -----END … KEY-----` on one line) put back in PEM's 64-character lines. */
function wholePem(key: string): string {
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(key);
  const body = m?.[2]?.replace(/\s+/g, "");
  if (!m || !body || !/^[A-Za-z0-9+/]+=*$/.test(body)) return key;
  return `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)?.join("\n") ?? body}\n-----END ${m[1]}-----\n`;
}
const b64url = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

const Installations = z.array(z.looseObject({ account: z.looseObject({ login: z.string() }).nullable(), permissions: z.record(z.string(), z.string()).optional() }));
/** RS256 App JWT: issued 60 s in the past (clock drift), valid 9 minutes (GitHub's cap is 10). */
function appJwt(appId: string, key: string, now: number): string {
  const iat = Math.floor(now / 1000) - 60;
  const body = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat, exp: iat + 540, iss: appId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key, "base64url")}`;
}

const Installation = z.looseObject({ id: z.number().int(), permissions: z.record(z.string(), z.string()).optional() });
const Token = z.looseObject({ token: z.string().min(1), expires_at: z.string() });
const AppIdentityAnswer = z.looseObject({ id: z.number().int(), slug: z.string().min(1) });
const Repo = z.looseObject({ default_branch: z.string().min(1), permissions: z.looseObject({ push: z.boolean().optional() }).optional() });
const OPEN_PULLS = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { associatedPullRequests(states: OPEN, first: 100) { nodes { number baseRepository { nameWithOwner } } } } }
}`;
const OpenPulls = z.looseObject({
  data: z.looseObject({ repository: z.looseObject({ ref: z.looseObject({ associatedPullRequests: z.looseObject({ nodes: z.array(z.looseObject({ number: z.number().int(), baseRepository: z.looseObject({ nameWithOwner: z.string() }) })) }) }).nullable() }).nullable() }),
  errors: z.array(z.unknown()).optional(),
});

/**
 * The App as a connection's account `app` (the module host's `AppMint`): a token narrowed to one repository and the
 * permissions asked, or undefined where the App is not set up, not installed there, or its installation has not accepted
 * one of them. It throws when the App is set up but unusable: a caller never sends as another identity instead.
 */
// `fresh`: a cached "not covered" is read again, for a write about to be filed as the owner.
export type AppIdentity = { id: string; login: string };
export type AppMint = {
  /** The code host's API origin: the only place this App's token is sent. */
  api: string;
  token(repo: string, permissions: Record<string, "read" | "write">, o?: { fresh?: boolean }): Promise<{ token: string; app: string } | undefined>;
  forget(repo: string): void;
  /** A write GitHub refused for a permission the token lacked, and whether that same operation was (until REFUSAL_MS passes): the module host files the next one as refused. */
  refused(repo: string, permissions: Record<string, "read" | "write">, operation?: string): void;
  lacks(repo: string, permissions: Record<string, "read" | "write">, operation?: string): boolean;
  /** The App's id and bot login, read once and cached; undefined when it is not set up, a throw when the read fails. */
  identity(): Promise<AppIdentity | undefined>;
};
/**
 * Why the App could not give a box its token: `not_set_up` (no App in the vault), `not_installed` (not on that repository),
 * `lacks` (its installation has not accepted a permission the token needs) or `broken` (an id or key GitHub refuses).
 */
export type AppGapKind = "not_set_up" | "not_installed" | "lacks" | "broken";
export class AppGap extends Error {
  readonly gap: AppGapKind;
  constructor(gap: AppGapKind, message: string) {
    super(message);
    this.gap = gap;
  }
}
class NotSetUp extends AppGap {
  constructor(message: string) {
    super("not_set_up", message);
  }
}

// The App's id and key are read from the credential store on every mint (`github-app/app_id`, `github-app/key.pem`; the
// checker App's are the github module's pasted secrets, `names`), so a new App works without a restart. The key is used only
// to sign here and is never logged.
export function githubCodeHost(secret: (name: string) => string | undefined, o: { fetchImpl?: typeof fetch; now?: () => number; api?: string; names?: { id: string; key: string; label: string }; /** The owner's own GitHub sign-in token, when GitHub is connected: the credential where the App is not installed (`as`). */ owner?: () => Promise<string | undefined> } = {}): CodeHost & { app: AppMint; /** The accounts the App is installed on, and what each installation accepted (the setup's Test). */ installations(): Promise<{ login: string; permissions: Record<string, string> }[]> } {
  const names = o.names ?? { id: "github-app/app_id", key: "github-app/key.pem", label: "GitHub App" };
  const fetchImpl = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const api = o.api ?? API;
  type Install = { id: number | null; permissions: Record<string, string>; at: number };
  const installs = new Map<string, Install>();
  const installsPending = new Map<string, Promise<Install>>();
  const tokens = new Map<string, { token: string; expiresAt: Date }>();
  const tokensPending = new Map<string, Promise<{ token: string; expiresAt: Date } | undefined>>();
  // What the owner's sign-in sees of a repository (`null`: not at all; else whether it may push), by sign-in and repository.
  const seen = new Map<string, { push: boolean | null; at: number }>();
  // Whether a repository is public, by repository: an unauthenticated lookup, kept so repeated asks for one upstream repo
  // don't spend GitHub's shared rate limit. An inconclusive answer is kept no longer than the call.
  const publics = new Map<string, { visibility: RepoVisibility; at: number }>();
  const publicsPending = new Map<string, Promise<RepoVisibility>>();
  // Writes GitHub refused for a permission the token lacked, by App, repository, operation and permissions: told once, not retried until REFUSAL_MS passes.
  const refusals = new Map<string, number>();
  const refusalKey = (repo: string, permissions: Record<string, string>, operation: string) =>
    `${secret(names.id)?.trim() ?? ""}:${repo.toLowerCase()}:${operation}:${JSON.stringify(Object.entries(permissions).sort())}`;
  let who: { for: string; identity: AppIdentity; at: number } | undefined;
  const creds = () => {
    const id = secret(names.id)?.trim();
    const key = secret(names.key);
    if (!id && !key) throw new NotSetUp(`the ${names.label} is not set up: its id or key is missing`);
    if (!id || !/^[0-9]{1,12}$/.test(id) || !key?.includes("PRIVATE KEY")) throw new AppGap("broken", `the ${names.label}'s id or key in the vault is not usable`);
    return { id, key: wholePem(key) };
  };
  const headers = (auth?: string, body?: unknown) => ({ ...(auth ? { authorization: `Bearer ${auth}` } : {}), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq", ...(body ? { "content-type": "application/json" } : {}) });
  const call = async (method: string, path: string, auth: string | undefined, body?: unknown) => {
    const res = await fetchImpl(`${api}${path}`, {
      method,
      headers: headers(auth, body),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const json: unknown = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  // Concurrent asks for the same credential share one GitHub call instead of each minting its own.
  const single = <T>(pending: Map<string, Promise<T>>, k: string, make: () => Promise<T>): Promise<T> => {
    const hit = pending.get(k);
    if (hit) return hit;
    const p = make().finally(() => pending.delete(k));
    pending.set(k, p);
    return p;
  };
  // One App's credentials for a lookup and its mint, so a token is never labelled with an App that didn't make it.
  type Creds = ReturnType<typeof creds>;
  const installation = async (repo: string, c: Creds = creds()): Promise<{ id: number | null; permissions: Record<string, string> }> => {
    const [owner, name] = repoParts(repo);
    // Keyed by the App too, so a replaced App takes effect without a restart.
    const k = `${c.id}:${repo.toLowerCase()}`;
    const hit = installs.get(k);
    if (hit && now() - hit.at < (hit.id === null ? MISS_MS : LOOKUP_MS)) return hit;
    return single(installsPending, k, async () => {
      const r = await call("GET", `/repos/${owner}/${name}/installation`, appJwt(c.id, c.key, now()));
      // GitHub refuses the App's own JWT: the id and key don't make a working App (deleted on GitHub, or a key it revoked).
      if (r.status === 401) throw new AppGap("broken", `GitHub refused the ${names.label}'s key (it said 401): it may have been deleted or its key revoked`);
      if (r.status !== 200 && r.status !== 404) throw new Error(`the GitHub App could not look up ${repo}'s installation (GitHub said ${r.status})`);
      const got = r.status === 200 ? Installation.parse(r.json) : undefined;
      const found = { id: got?.id ?? null, permissions: got?.permissions ?? {}, at: now() };
      installs.set(k, found);
      return found;
    });
  };
  // A token narrowed to this one repository and these permissions; undefined where the installation is gone or GitHub
  // says it does not grant them (the cached lookup is dropped, so the next one reads it again).
  const mint = async (repo: string, permissions: Record<string, string>, c: Creds = creds()): Promise<{ token: string; expiresAt: Date } | undefined> => {
    const [, name] = repoParts(repo);
    const id = (await installation(repo, c)).id;
    if (id === null) return undefined;
    const k = `${c.id}:${repo.toLowerCase()}:${JSON.stringify(Object.entries(permissions).sort())}`;
    const hit = tokens.get(k);
    if (hit && hit.expiresAt.getTime() - now() > TOKEN_SLACK_MS) return hit;
    return single(tokensPending, k, async () => {
      const r = await call("POST", `/app/installations/${id}/access_tokens`, appJwt(c.id, c.key, now()), { repositories: [name], permissions });
      // A gone installation is a definite no; any other refusal (a 422 may be abuse protection) says nothing about coverage.
      if (r.status === 404) {
        forget(repo);
        return undefined;
      }
      if (r.status !== 201) {
        forget(repo);
        throw new Error(`the GitHub App could not mint a token for ${repo} (GitHub said ${r.status})`);
      }
      const t = Token.parse(r.json);
      const minted = { token: t.token, expiresAt: new Date(Date.parse(t.expires_at) || now() + 3_600_000) };
      tokens.set(k, minted);
      return minted;
    });
  };
  const LEVEL: Record<string, number> = { read: 1, write: 2, admin: 3 };
  const forget = (repo: string) => {
    const r = repo.toLowerCase();
    for (const k of installs.keys()) if (k.endsWith(`:${r}`)) installs.delete(k);
    for (const k of tokens.keys()) if (k.split(":")[1] === r) tokens.delete(k);
  };
  // The App's alone (a box's `gh`): what is missing is said as an AppGap, so the caller can tell the owner what to do.
  const token = async (repo: string, access: Access) => {
    const c = creds();
    const want = PERMISSIONS[access];
    const inst = await installation(repo, c);
    // A "not installed" answer is not kept: the owner installing it is seen on the next ask.
    if (inst.id === null) {
      forget(repo);
      throw new AppGap("not_installed", `the GitHub App is not installed on ${repo}`);
    }
    const missing = Object.entries(want).filter(([p, l]) => (LEVEL[inst.permissions[p] ?? ""] ?? 0) < (LEVEL[l] ?? 3)).map(([p]) => p);
    if (missing.length) {
      forget(repo);
      throw new AppGap("lacks", `the GitHub App's installation on ${repo} has not accepted ${missing.join(" and ")}`);
    }
    const t = await mint(repo, want, c);
    if (!t) throw new AppGap("not_installed", `the GitHub App is not installed on ${repo}`);
    return t;
  };
  const identity = async (): Promise<AppIdentity | undefined> => {
    try {
      const c = creds();
      if (who?.for === c.id && now() - who.at < LOOKUP_MS) return who.identity;
      const r = await call("GET", "/app", appJwt(c.id, c.key, now()));
      if (r.status !== 200) throw new Error(`the ${names.label} could not be read (GitHub said ${r.status})`);
      const app = AppIdentityAnswer.parse(r.json);
      const got = { id: String(app.id), login: `${app.slug}[bot]` };
      who = { for: c.id, identity: got, at: now() };
      return got;
    } catch (err) {
      if (err instanceof NotSetUp) return undefined;
      throw err;
    }
  };
  const app: AppMint = {
    api: new URL(api).origin,
    identity,
    async token(repo, permissions, o = {}) {
      try {
        const c = creds();
        const covers = (i: { id: number | null; permissions: Record<string, string> }) => i.id !== null && Object.entries(permissions).every(([p, l]) => (LEVEL[i.permissions[p] ?? ""] ?? 0) >= (LEVEL[l] ?? 3));
        let inst = await installation(repo, c);
        if (!covers(inst) && o.fresh) {
          forget(repo);
          inst = await installation(repo, c);
        }
        if (!covers(inst)) return undefined;
        const t = await mint(repo, permissions, c);
        return t ? { token: t.token, app: c.id } : undefined;
      } catch (err) {
        if (err instanceof NotSetUp) return undefined;
        throw err;
      }
    },
    forget,
    refused: (repo, permissions, operation) => {
      if (operation) refusals.set(refusalKey(repo, permissions, operation), now());
    },
    lacks: (repo, permissions, operation) => operation !== undefined && now() - (refusals.get(refusalKey(repo, permissions, operation)) ?? -Infinity) < REFUSAL_MS,
  };
  // The owner's sign-in, when GitHub is connected: a lookup that fails reads as signed out (the App, or no credential, then serves).
  const signedIn = async (): Promise<string | undefined> => (await o.owner?.().catch(() => undefined))?.trim() || undefined;
  const as: CodeHost["as"] = async (repo, access, o = {}) => {
    if (o.owner) {
      const own = await signedIn();
      if (own) return { token: own, as: "owner" };
    }
    // The App where it is installed and its installation has accepted what the request needs (an unexpected failure of its own is thrown, never a quiet switch to the owner).
    const t = await app.token(repo, PERMISSIONS[access]);
    if (t) return { token: t.token, as: "app" };
    const owner = await signedIn();
    if (owner) return { token: owner, as: "owner" };
    if (access === "read" || access === "pulls") return { token: "", as: "anonymous" };
    throw new Error(`the GitHub App is not installed on ${repo} (or has not accepted ${Object.keys(PERMISSIONS[access]).join(" and ")}), and GitHub is not signed in`);
  };
  return {
    app,
    async installations() {
      const c = creds();
      const r = await call("GET", "/app/installations?per_page=100", appJwt(c.id, c.key, now()));
      if (r.status !== 200) throw new Error(`GitHub could not list the ${names.label}'s installations (it said ${r.status})`);
      return Installations.parse(r.json).flatMap((i) => (i.account ? [{ login: i.account.login, permissions: i.permissions ?? {} }] : []));
    },
    async reachable(repo, o = {}) {
      if (o.fresh) forget(repo);
      try {
        const inst = await installation(repo);
        // To push, the installation must have accepted contents write; else the owner's sign-in decides.
        if (inst.id !== null && (!o.write || (LEVEL[inst.permissions.contents ?? ""] ?? 0) >= 2)) return true;
      } catch (e) {
        if (!(e instanceof NotSetUp)) throw e;
      }
      const owner = await signedIn();
      if (!owner) return false;
      // Asked on every scope check (a box's each git-token ask, each bundle), so the sign-in's answer is kept as an installation's is.
      const k = `${createHash("sha256").update(owner).digest("hex").slice(0, 16)}:${repo.toLowerCase()}`;
      const hit = o.fresh ? undefined : seen.get(k);
      let push = hit && now() - hit.at < (hit.push === true ? LOOKUP_MS : MISS_MS) ? hit.push : undefined;
      if (push === undefined) {
        const [org, name] = repoParts(repo);
        const r = await call("GET", `/repos/${org}/${name}`, owner);
        // A repository the sign-in cannot see is answered 404.
        if (r.status === 404) push = null;
        else if (r.status !== 200) throw new Error(`GitHub could not look up ${repo} (it said ${r.status})`);
        else push = Repo.parse(r.json).permissions?.push === true;
        seen.set(k, { push, at: now() });
      }
      return push !== null && (!o.write || push);
    },
    async visibility(repo) {
      const k = repo.toLowerCase();
      const hit = publics.get(k);
      if (hit && now() - hit.at < (hit.visibility === "public" ? LOOKUP_MS : MISS_MS)) return hit.visibility;
      return single(publicsPending, k, async () => {
        try {
          const [owner, name] = repoParts(repo);
          // Unauthenticated: a private repository answers 404 as a missing one does; rate limits, 5xx and the rest say nothing definite.
          const r = await fetchImpl(`${api}/repos/${owner}/${name}`, { headers: headers(), signal: AbortSignal.timeout(5_000) });
          const seen: RepoVisibility = r.status === 200 ? "public" : r.status === 404 ? "not-public" : "unknown";
          if (seen !== "unknown") publics.set(k, { visibility: seen, at: now() });
          return seen;
        } catch {
          return "unknown";
        }
      });
    },
    as,
    token,
    async ownerCommit(repo, c) {
      const token = await signedIn();
      if (!token) return { refused: "GitHub is not signed in, so nothing was sent" };
      const [owner, name] = repoParts(repo);
      const said = (r: { status: number; json: unknown }) => z.looseObject({ message: z.string().optional() }).safeParse(r.json).data?.message ?? `HTTP ${r.status}`;
      if (c.create) {
        const r = await call("POST", `/repos/${owner}/${name}/git/refs`, token, { ref: `refs/heads/${c.branch}`, sha: c.expected }).catch((e: unknown) => ({ status: 0, json: { message: String(e) } }));
        // A branch made with nothing on it yet changes no work: any failure here is a refusal.
        if (r.status !== 201) return { refused: `GitHub did not create \`${c.branch}\` (${said(r).slice(0, 200)})` };
      }
      const lines = c.message.split("\n");
      const input = {
        branch: { repositoryNameWithOwner: `${owner}/${name}`, branchName: c.branch },
        expectedHeadOid: c.expected,
        message: { headline: (lines[0] ?? "").trim().slice(0, 250) || "Update", body: lines.slice(1).join("\n").trim() },
        fileChanges: {
          additions: Object.entries(c.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => ({ path, contents: bytes.toString("base64") })),
          deletions: [...c.deletions].sort().map((path) => ({ path })),
        },
      };
      let r: { status: number; json: unknown };
      try {
        r = await call("POST", "/graphql", token, { query: OWNER_COMMIT, variables: { input } });
      } catch (e) {
        return { unanswered: String(e).slice(0, 200) };
      }
      const got = OwnerCommitAnswer.safeParse(r.json);
      const made = got.success ? got.data.data?.createCommitOnBranch?.commit?.oid : undefined;
      const errors = got.success ? (got.data.errors ?? []) : [];
      if (r.status < 300 && made && !errors.length) return { sha: made };
      const why = errors.map((e) => e.message ?? "").filter(Boolean).join("; ") || said(r);
      // A 5xx, a rate limit, or an answer with neither a commit nor an error says nothing about what GitHub did.
      if (r.status >= 500 || r.status === 429 || /rate limit/i.test(why) || (r.status < 300 && !errors.length)) return { unanswered: why.slice(0, 200) };
      return { refused: pushReason(why) };
    },
    async defaultBranch(repo) {
      const [owner, name] = repoParts(repo);
      const r = await call("GET", `/repos/${owner}/${name}`, (await as(repo, "read")).token || undefined);
      if (r.status !== 200) throw new Error(`GitHub could not read ${repo} (it said ${r.status})`);
      return Repo.parse(r.json).default_branch;
    },
    remote: (repo) => `https://github.com/${repoParts(repo).join("/")}.git`,
    // Open PRs whose head is this branch, into any repository of its fork network (GitHub's head-ref association).
    // An answer that cannot be read throws: an unverifiable PR refuses the push.
    async openPulls(repo, branch) {
      const [owner, name] = repoParts(repo);
      // The App where installed, else the owner's sign-in: a push needs this answer with no App too.
      const r = await call("POST", "/graphql", (await as(repo, "pulls")).token || undefined, { query: OPEN_PULLS, variables: { owner, name, ref: `refs/heads/${branch}` } });
      const got = OpenPulls.safeParse(r.json);
      if (r.status !== 200 || !got.success || got.data.errors?.length) throw new Error(`GitHub could not list the pull requests of ${repo}'s ${branch} (it said ${r.status})`);
      // No repository means nothing was looked up; a repository without the branch has no PR on it.
      if (!got.data.data.repository) throw new Error(`GitHub did not show ${repo}, so its pull requests could not be checked`);
      return (got.data.data.repository.ref?.associatedPullRequests.nodes ?? []).map((p) => ({ number: p.number, repo: p.baseRepository.nameWithOwner }));
    },
  };
}

// Org `local`: the bare repos `codehost-local` keeps under the data directory (`<dir>/<repo>.git`). No credential exists.
export function localCodeHost(dir: string): CodeHost {
  const path = (repo: string) => {
    const [owner, name] = repoParts(repo);
    if (owner !== "local") throw new Error(`${repo} is not a local repository`);
    return join(dir, `${name}.git`);
  };
  const git = async (repo: string, args: string[]) => {
    const p = Bun.spawn(["git", "--git-dir", path(repo), ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: dir } });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    if (code !== 0) throw new Error(`git could not read ${repo}`);
    return out.trim();
  };
  return {
    async defaultBranch(repo) {
      const head = await git(repo, ["symbolic-ref", "HEAD"]);
      if (!head.startsWith("refs/heads/")) throw new Error(`${repo}'s HEAD names no branch`);
      return head.slice("refs/heads/".length);
    },
    token: async () => ({ token: "", expiresAt: new Date(8.64e15) }),
    as: async () => ({ token: "", as: "anonymous" }),
    reachable: async (repo) => {
      try {
        return statSync(path(repo)).isDirectory() && existsSync(join(path(repo), "HEAD"));
      } catch {
        return false;
      }
    },
    visibility: async () => "not-public",
    remote: path,
    // Change requests on this server are 3b's codehost-local; until it binds publish facts, none is open.
    openPulls: async () => [],
  };
}

// One path for every repo: org `local` goes to the local arm, everything else to the code host the install has.
export function codeHostFor(o: { local: CodeHost; github?: CodeHost }): CodeHost {
  const pick = (repo: string): CodeHost => {
    if (repoParts(repo)[0] === "local") return o.local;
    if (!o.github) throw new Error(`no code host serves ${repo}: the install has no GitHub App`);
    return o.github;
  };
  return {
    defaultBranch: (repo) => pick(repo).defaultBranch(repo),
    token: (repo, access) => pick(repo).token(repo, access),
    as: (repo, access, ao) => pick(repo).as(repo, access, ao),
    reachable: async (repo, ro) => (repoParts(repo)[0] === "local" || o.github ? pick(repo).reachable(repo, ro) : false),
    visibility: async (repo) => (repoParts(repo)[0] === "local" || o.github ? pick(repo).visibility(repo) : "unknown"),
    remote: (repo) => pick(repo).remote(repo),
    openPulls: (repo, branch) => pick(repo).openPulls(repo, branch),
    ownerCommit: async (repo, c) => {
      const h = pick(repo);
      return h.ownerCommit ? h.ownerCommit(repo, c) : { refused: `${repo}'s code host can't make a commit as the owner` };
    },
  };
}

// Where an agent's work may go is the owner's listing, and the install must be able to reach the repo as itself: the App where
// installed, else the owner's own GitHub sign-in (`reachable`; `write` for a publish). Listing alone grants nothing: the scope
// is the agents orgs, the product repo, the repos the owner listed for the Maintainer or Ship, and `local/*`;
// never the instance repo, wherever it lives.
/** `gap`: the App itself is what fails (GitHub refuses its key), which only the owner fixes. */
type ScopeRefusal = { code: "out_of_scope" | "no_access" | "unavailable"; why: string; gap?: AppGapKind };
/** Where the owner lists the repositories agents work on, as words with the Board link to it. */
const SCOPE_SETTING = "the GitHub settings (Fleet's GitHub org, or the Maintainer's or Ship's repositories) at #/agents/modules/github";
export async function scopeRefusal(repo: string, d: { codeHost: CodeHost; listed(repo: string): boolean }, o: { write?: boolean } = {}): Promise<ScopeRefusal | undefined> {
  try {
    repoParts(repo);
  } catch {
    return { code: "out_of_scope", why: "give the repository as owner/name" };
  }
  if (!d.listed(repo)) return { code: "out_of_scope", why: `${repo} is not one of the repositories agents work on: the owner adds it in ${SCOPE_SETTING}` };
  try {
    if (await d.codeHost.reachable(repo, o.write ? { write: true } : {})) return undefined;
  } catch (e) {
    if (e instanceof AppGap) return { code: "unavailable", gap: e.gap, why: `AidenHQ's GitHub App isn't working (${e.message.slice(0, 200)}): the owner removes it and creates it again on the board (#/connections/setup/github?flow=app-remove)` };
    return { code: "unavailable", why: `GitHub could not be asked about ${repo} just now (${e instanceof Error ? e.message.slice(0, 200) : "it failed"}): try again shortly` };
  }
  return { code: "no_access", why: `AidenHQ can't ${o.write ? "push to" : "reach"} ${repo} on GitHub: the owner signs in to GitHub on the board (Connections) with an account that can${o.write ? " push to" : " see"} it, or installs the GitHub App on it` };
}
export async function repoScope(repo: string, d: { codeHost: CodeHost; listed(repo: string): boolean }, o: { write?: boolean } = {}): Promise<boolean> {
  return (await scopeRefusal(repo, d, o)) === undefined;
}
