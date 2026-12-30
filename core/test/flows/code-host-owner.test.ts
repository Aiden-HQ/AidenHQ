import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppGap, codeHostFor, githubCodeHost, githubPulls, localCodeHost, repoScope } from "../../src/sandbox/index.ts";

// The code host's credential (`codeHost.as`): the App where it is installed and has accepted the permissions, else the
// owner's own GitHub sign-in, else nothing for a read; `token` stays the App's alone, the one a box may be handed.

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const WRITE = { contents: "write", pull_requests: "write", workflows: "write", metadata: "read" };

/** A GitHub that has the App installed on `installed` (with what it accepted) and sees `visible` repositories as the owner (with push rights or not). */
function github(o: { installed?: Record<string, Record<string, string>>; visible?: Record<string, boolean> }) {
  const seen: { method: string; path: string; auth: string | null }[] = [];
  const fetchImpl = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get("authorization");
      seen.push({ method: init?.method ?? "GET", path: url.pathname, auth });
      const inst = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname)?.[1];
      if (inst) return o.installed?.[inst] ? Response.json({ id: 7, permissions: o.installed[inst] }) : Response.json({ message: "Not Found" }, { status: 404 });
      if (url.pathname === "/app/installations/7/access_tokens") return Response.json({ token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      const repo = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1];
      if (repo && auth === "Bearer owner-token") return o.visible && repo in o.visible ? Response.json({ default_branch: "main", permissions: { push: o.visible[repo] } }) : Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ default_branch: "main" });
    },
    { preconnect: () => undefined },
  );
  return { seen, fetchImpl };
}
const host = (g: ReturnType<typeof github>, o: { app?: boolean; owner?: string } = {}) =>
  githubCodeHost((n) => (o.app === false ? undefined : ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n]), { api: "https://api.test", fetchImpl: g.fetchImpl, ...(o.owner ? { owner: async () => o.owner } : {}) });

test("an owner commit refusal keeps GitHub's words so the push path classifies a repository rule", async () => {
  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/graphql") {
        return Response.json({
          errors: [
            { message: "remote: error: GH006: Protected branch update failed for refs/heads/agent/1/x. https://docs.github.com/branches" },
            { message: "At least 1 approving review is required by reviewers with write access." },
          ],
        });
      }
      return Response.json({ default_branch: "main" });
    },
    { preconnect: () => undefined },
  );
  const h = githubCodeHost(() => undefined, { api: "https://api.test", fetchImpl, owner: async () => "owner-token" });
  const got = await h.ownerCommit?.("acme/api", { branch: "agent/1/x", expected: "a".repeat(40), create: false, message: "fix: a", files: {}, deletions: [] });
  expect(got).toEqual({ refused: expect.stringContaining("GH006: Protected branch update failed") });
});

test("the App's credential where it is installed; the owner's sign-in where it is not; a read needs neither", async () => {
  const g = github({ installed: { "acme/api": WRITE } });
  const h = host(g, { owner: "owner-token" });
  expect(await h.as("acme/api", "write")).toEqual({ token: "app-token", as: "app" });
  expect(await h.as("acme/other", "write")).toEqual({ token: "owner-token", as: "owner" });
  expect(await h.as("acme/other", "pulls_write")).toEqual({ token: "owner-token", as: "owner" });
  // An installation that has not accepted a permission does not cover it: the sign-in serves that request, and the App the ones it covers.
  const narrow = host(github({ installed: { "acme/api": { contents: "read", metadata: "read" } } }), { owner: "owner-token" });
  expect(await narrow.as("acme/api", "write")).toEqual({ token: "owner-token", as: "owner" });
  expect(await narrow.as("acme/api", "read")).toMatchObject({ as: "app" });
  // GitHub not connected: a public repository is read with no credential, and nothing is written.
  const none = host(github({}));
  expect(await none.as("acme/other", "read")).toEqual({ token: "", as: "anonymous" });
  await expect(none.as("acme/other", "write")).rejects.toThrow("GitHub is not signed in");
  // No App set up at all is the same, not a failure.
  expect(await host(github({}), { app: false, owner: "owner-token" }).as("acme/other", "write")).toEqual({ token: "owner-token", as: "owner" });
  // `owner`: a read the App's installation cannot make (a branch's classic protection) goes as the sign-in even where the App is installed.
  expect(await h.as("acme/api", "read", { owner: true })).toEqual({ token: "owner-token", as: "owner" });
  expect(await none.as("acme/api", "read", { owner: true })).toMatchObject({ as: "anonymous" });
});

test("concurrent credentials for one repository share one installation lookup and one token mint", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const asked: string[] = [];
  const fetchImpl = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      asked.push(`${init?.method ?? "GET"} ${url.pathname}`);
      await gate;
      if (url.pathname === "/repos/acme/api/installation") return Response.json({ id: 7, permissions: { contents: "read", pull_requests: "read" } });
      if (url.pathname === "/repos/acme/web/installation") return Response.json({ id: 7, permissions: { contents: "read", pull_requests: "read" } });
      if (url.pathname === "/app/installations/7/access_tokens") return Response.json({ token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  const h = githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n], { api: "https://api.test", fetchImpl });
  const same = Promise.all([h.as("acme/api", "read"), h.as("acme/api", "read"), h.as("acme/api", "read")]);
  const distinct = Promise.all([h.as("acme/web", "read"), h.as("acme/api", "pulls")]);
  release();
  for (const r of await same) expect(r).toEqual({ token: "app-token", as: "app" });
  for (const r of await distinct) expect(r).toEqual({ token: "app-token", as: "app" });
  // One installation read and one mint for acme/api's read; acme/web and acme/api's pulls are separate scopes.
  expect(asked.filter((a) => a === "GET /repos/acme/api/installation")).toHaveLength(1);
  expect(asked.filter((a) => a === "GET /repos/acme/web/installation")).toHaveLength(1);
  expect(asked.filter((a) => a === "POST /app/installations/7/access_tokens")).toHaveLength(3);
  // The settled cache serves the next call with no further requests.
  expect(await h.as("acme/api", "read")).toEqual({ token: "app-token", as: "app" });
  expect(asked).toHaveLength(5);
});

test("a failed token mint is shared by concurrent callers and retried on the next ask", async () => {
  let fail = true;
  let mints = 0;
  const fetchImpl = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/acme/api/installation") return Response.json({ id: 7, permissions: { contents: "read" } });
      if (url.pathname === "/app/installations/7/access_tokens") {
        mints += 1;
        return fail
          ? Response.json({ message: "abuse protection" }, { status: 422 })
          : Response.json({ token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  const h = githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n], { api: "https://api.test", fetchImpl });
  const failed = await Promise.allSettled([h.as("acme/api", "read"), h.as("acme/api", "read")]);
  for (const r of failed) expect(r.status === "rejected" ? String(r.reason) : "").toContain("GitHub said 422");
  expect(mints).toBe(1);
  fail = false;
  expect(await h.as("acme/api", "read")).toEqual({ token: "app-token", as: "app" });
  expect(mints).toBe(2);
});

test("the credential a box may be handed is the App's alone, never the owner's sign-in", async () => {
  const h = host(github({}), { owner: "owner-token" });
  // Not installed: `token` refuses rather than hand out the sign-in, which only the kernel's own git and API calls use.
  await expect(h.token("acme/other", "pulls")).rejects.toThrow("the GitHub App is not installed");
  const installed = host(github({ installed: { "acme/api": WRITE } }), { owner: "owner-token" });
  expect((await installed.token("acme/api", "pulls")).token).toBe("app-token");
});

test("a repository is reachable through the App, or through a sign-in that sees it (and, to push, can push)", async () => {
  const g = github({ installed: { "acme/api": WRITE }, visible: { "acme/mine": true, "acme/readonly": false } });
  const h = host(g, { owner: "owner-token" });
  expect(await h.reachable("acme/api", { write: true })).toBe(true);
  expect(await h.reachable("acme/mine", { write: true })).toBe(true);
  expect(await h.reachable("acme/readonly")).toBe(true);
  expect(await h.reachable("acme/readonly", { write: true })).toBe(false);
  expect(await h.reachable("acme/gone")).toBe(false);
  expect(await host(github({ visible: { "acme/mine": true } })).reachable("acme/mine")).toBe(false);
  // The public default-branch read carries no credential where there is none.
  const open = github({});
  expect(await host(open, { app: false }).defaultBranch("acme/public")).toBe("main");
  expect(open.seen.at(-1)?.auth).toBeNull();
});

/** A GitHub for the branch rules and the signed commit. */
function rules(o: { rules?: { status: number; body: unknown }; classic?: { status: number; body: unknown }; commit?: { status: number; body?: unknown } | "drop" }) {
  const asked: string[] = [];
  const fetchImpl = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      asked.push(`${init?.method ?? "GET"} ${url.pathname} ${new Headers(init?.headers).get("authorization")}`);
      if (url.pathname.includes("/rules/branches/")) return Response.json(o.rules?.body ?? [], { status: o.rules?.status ?? 200 });
      if (url.pathname.includes("/protection/required_signatures")) return Response.json(o.classic?.body ?? { message: "Branch not protected" }, { status: o.classic?.status ?? 404 });
      if (url.pathname === "/graphql") {
        if (o.commit === "drop") throw new Error("socket hang up");
        return Response.json(o.commit?.body ?? {}, { status: o.commit?.status ?? 200 });
      }
      return Response.json({}, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  const who = (kind: string) => async (_repo: string, _access: string, a?: { owner?: boolean }) => ({ token: a?.owner ? "owner-token" : `${kind}-token`, as: "app" as const });
  return { asked, pulls: githubPulls({ codeHost: { as: who("app") }, fetchImpl, api: "https://api.test" }) };
}

test("a branch requires signed commits by a ruleset or by classic protection, read as the owner; an unanswered read is no guess", async () => {
  expect(await rules({ rules: { status: 200, body: [{ type: "required_signatures" }] } }).pulls.requiresSignatures("acme/app", "main")).toBe(true);
  expect(await rules({ rules: { status: 200, body: [{ type: "pull_request" }] } }).pulls.requiresSignatures("acme/app", "main")).toBe(false);
  const classic = rules({ classic: { status: 200, body: { enabled: true } } });
  expect(await classic.pulls.requiresSignatures("acme/app", "release/v2")).toBe(true);
  expect(classic.asked).toEqual(["GET /repos/acme/app/rules/branches/release/v2 Bearer app-token", "GET /repos/acme/app/branches/release%2Fv2/protection/required_signatures Bearer owner-token"]);
  // A private repository on a plan without rulesets has none; classic protection that is off is no requirement.
  const limited = { status: 403, body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } };
  expect(await rules({ rules: limited, classic: limited }).pulls.requiresSignatures("acme/app", "main")).toBe(false);
  expect(await rules({ classic: { status: 200, body: { enabled: false } } }).pulls.requiresSignatures("acme/app", "main")).toBe(false);
  // Classic protection nothing can read (no administration, no sign-in) is left to the push itself.
  expect(await rules({ classic: { status: 403, body: { message: "Resource not accessible by integration" } } }).pulls.requiresSignatures("acme/app", "main")).toBe(false);
  await expect(rules({ rules: { status: 500, body: { message: "boom" } } }).pulls.requiresSignatures("acme/app", "main")).rejects.toThrow("didn't say whether");
  await expect(rules({ classic: { status: 502, body: {} } }).pulls.requiresSignatures("acme/app", "main")).rejects.toThrow("didn't say whether");
});

test("GitHub's signed commit is its oid and tree; a refusal, a lost answer and an empty answer are told apart", async () => {
  const input = { branch: "main", expected: "a".repeat(40), message: "chore: start\n\nbody", files: { "a.txt": "A\n", "dir/b.txt": "B\n" }, workflows: false };
  const ok = rules({ commit: { status: 200, body: { data: { createCommitOnBranch: { commit: { oid: "c".repeat(40), tree: { oid: "d".repeat(40) } } } } } } });
  expect(await ok.pulls.commitOnBranch("acme/app", input)).toEqual({ sha: "c".repeat(40), tree: "d".repeat(40) });
  expect(await rules({ commit: { status: 200, body: { errors: [{ message: "Repository rule violations found" }] } } }).pulls.commitOnBranch("acme/app", input)).toEqual({ refused: "Repository rule violations found" });
  expect(await rules({ commit: { status: 502, body: { message: "Bad Gateway" } } }).pulls.commitOnBranch("acme/app", input)).toMatchObject({ unanswered: expect.any(String) });
  expect(await rules({ commit: { status: 200, body: {} } }).pulls.commitOnBranch("acme/app", input)).toMatchObject({ unanswered: expect.any(String) });
  expect(await rules({ commit: "drop" }).pulls.commitOnBranch("acme/app", input)).toMatchObject({ unanswered: "socket hang up" });
});

test("what the App lacks for a box's token is named, and a repository the App cannot reach is out of scope", async () => {
  const gap = async (p: Promise<unknown>) => p.then(() => "minted", (e: unknown) => (e instanceof AppGap ? e.gap : "other"));
  // No App, not installed there, installed without what the token needs, an id GitHub refuses.
  expect(await gap(host(github({}), { app: false, owner: "owner-token" }).token("acme/api", "pulls"))).toBe("not_set_up");
  expect(await gap(host(github({ installed: {} })).token("acme/api", "pulls"))).toBe("not_installed");
  expect(await gap(host(github({ installed: { "acme/api": { contents: "read", metadata: "read" } } })).token("acme/api", "pulls"))).toBe("lacks");
  const refused = Object.assign(async () => Response.json({ message: "Bad credentials" }, { status: 401 }), { preconnect: () => undefined });
  expect(await gap(githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n], { api: "https://api.test", fetchImpl: refused }).token("acme/api", "pulls"))).toBe("broken");

  // A signed-in owner with no App reaches the repos the sign-in sees: scope is the listing plus that reach, never the App alone.
  const codeHost = host(github({ visible: { "acme/mine": true, "acme/readonly": false } }), { app: false, owner: "owner-token" });
  const listed = (repo: string) => repo.startsWith("acme/");
  expect(await repoScope("acme/mine", { codeHost, listed }, { write: true })).toBe(true);
  expect(await repoScope("other/lib", { codeHost, listed })).toBe(false);
  expect(await repoScope("acme/readonly", { codeHost, listed }, { write: true })).toBe(false);
  expect(await repoScope("acme/gone", { codeHost, listed })).toBe(false);
  // An App GitHub refuses is the App's own failure, named as such, not "GitHub is down".
  const brokenApp = githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n], { api: "https://api.test", fetchImpl: refused, owner: async () => "owner-token" });
  expect(await repoScope("acme/mine", { codeHost: brokenApp, listed })).toBe(false);
  const down = githubCodeHost(() => undefined, { api: "https://api.test", fetchImpl: Object.assign(async () => Response.json({}, { status: 502 }), { preconnect: () => undefined }), owner: async () => "owner-token" });
  expect(await repoScope("acme/mine", { codeHost: down, listed })).toBe(false);
  // An install with no GitHub at all: its own local repositories are in scope, GitHub's are not reachable.
  const dir = mkdtempSync(join(tmpdir(), "scope-local-"));
  mkdirSync(join(dir, "app.git"));
  writeFileSync(join(dir, "app.git", "HEAD"), "ref: refs/heads/main\n");
  const local = codeHostFor({ local: localCodeHost(dir) });
  expect(await repoScope("local/app", { codeHost: local, listed: () => true })).toBe(true);
  expect(await repoScope("acme/mine", { codeHost: local, listed })).toBe(false);
});

test("a repository the install couldn't reach is asked again within a minute: a new installation or new access counts", async () => {
  let t = 1_000_000;
  const visible: Record<string, boolean> = {};
  const installed: Record<string, Record<string, string>> = {};
  const g = github({ installed, visible });
  const h = githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY } as Record<string, string>)[n], { api: "https://api.test", fetchImpl: g.fetchImpl, owner: async () => "owner-token", now: () => t });
  expect(await h.reachable("acme/new")).toBe(false);
  visible["acme/app"] = true;
  expect(await h.as("acme/app", "write")).toMatchObject({ as: "owner" });
  visible["acme/new"] = true;
  installed["acme/app"] = WRITE;
  expect(await h.reachable("acme/new")).toBe(false);
  t += 61_000;
  expect(await h.reachable("acme/new")).toBe(true);
  expect(await h.as("acme/app", "write")).toMatchObject({ as: "app" });
});
