import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { AppMint } from "../../src/modhost/index.ts";
import { installApps } from "../../src/code/index.ts";
import { githubCodeHost } from "../../src/sandbox/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { sharedGithub, CONN, type GithubWorld } from "../github-world.ts";
import { until } from "../until.ts";

// Who GitHub hears from (docs/design/github-identity.md): the install's App where it is installed with the permission a
// request needs, bound when a write is filed and never swapped for the owner's sign-in afterwards; and an organization that
// refuses the sign-in is a need the owner is told about once. Synthetic data only, against a fake GitHub.

let g: GithubWorld | undefined;
// One world per file (a boot is a second): each test sets the Apps it needs, and the world is reset between them.
const pool = sharedGithub();
// The writes of the tests before this one stay in the world: `earlier` is how many to skip.
let earlier = 0;
const world = (o: { app?: (api: string) => AppMint; checker?: (api: string) => AppMint; review?: () => Promise<void>; credentials?: Record<string, Record<string, string>> } = {}, key = "apps") =>
  pool(key, { dynamicMints: true, ...(o.credentials ? { credentials: o.credentials } : {}) }).then(async (w) => {
    await w.h.q("update core.tools set review = 'none' where tool = 'github_issue_comment'");
    earlier = Number((await w.h.q("select count(*)::int as n from core.writes"))[0]?.n);
    if (o.app) w.useApp(o.app);
    if (o.checker) w.useChecker(o.checker);
    if (o.review) w.hooks.review = o.review;
    return w;
  });

const SHA = "b".repeat(40);
const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
const OWNER = "Bearer token-gh";
const APP = "Bearer app-token";
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const mutations = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET" && !path(r).startsWith("/app/"));

// The real mint (core/src/sandbox/codehost.ts) against the fake, with a clock the test moves; `installed` lists the repos
// the App is installed on, with what its installation accepted.
function app(o: { installed: Record<string, Record<string, string>>; key?: string; clock?: { now: number }; secrets?: Record<string, string> }) {
  const secrets: Record<string, string> = Object.assign(o.secrets ?? {}, { "github-app/app_id": "12345", "github-app/key.pem": o.key ?? KEY });
  return (api: string) => githubCodeHost((n) => secrets[n], { api, now: () => o.clock?.now ?? Date.now(), fetchImpl: fetch }).app;
}
function answers(w: GithubWorld, o: { installed: Record<string, Record<string, string>>; write?: (r: Seen) => { status: number; body?: unknown; headers?: Record<string, string> } }) {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    const inst = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(p)?.[1];
    if (inst) return o.installed[inst] ? { status: 200, body: { id: 7, permissions: o.installed[inst] } } : { status: 404, body: { message: "Not Found" } };
    if (p === "/app") return { status: 200, body: { id: 12345, slug: "aidenhq" } };
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (r.method !== "GET") return o.write?.(r) ?? { status: 201, body: { id: 1 } };
    // The escalation gate reads the issue's label timeline and the signed-in account; neither is what this test varies.
    if (p === "/user") return { status: 200, body: { login: "owner" } };
    if (p.endsWith("/comments") || p.endsWith("/timeline")) return { status: 200, body: [] };
    return { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/issues/7", title: "t", state: "open", labels: [], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", comments: 0 } };
  };
}
const status = (repo: string) => ({ repo, sha: SHA, context: "aidenhq/review", state: "success", description: "passed" });

test("a write on a repo the App covers is filed and sent as the App, a read too; elsewhere the owner's sign-in", async () => {
  const installed: Record<string, Record<string, string>> = { "acme/api": { statuses: "write", issues: "write", metadata: "read" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed });
  expect(await g.call("github_commit_status", status("acme/api"))).toMatchObject({ kind: "ok" });
  expect(await g.call("github_commit_status", status("other/web"))).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_read", { url: "acme/api#7" })).toMatchObject({ kind: "ok" });
  const [onApp, onOther] = mutations(g);
  expect([path(onApp!), onApp?.headers.authorization]).toEqual([`/repos/acme/api/statuses/${SHA}`, APP]);
  expect([path(onOther!), onOther?.headers.authorization]).toEqual([`/repos/other/web/statuses/${SHA}`, OWNER]);
  expect(g.vendor.seen.find((r) => path(r) === "/repos/acme/api/issues/7")?.headers.authorization).toBe(APP);
  // The installation token is asked for exactly the permission each request needs.
  expect(g.vendor.seen.filter((r) => path(r) === "/app/installations/7/access_tokens").map((r) => JSON.parse(r.body.toString()))).toEqual([
    { repositories: ["api"], permissions: { statuses: "write" } },
    { repositories: ["api"], permissions: { issues: "read" } },
  ]);
  expect((await g.h.q(`select tool, account from core.writes order by created_at offset ${earlier}`)).map((w) => w.account)).toEqual(["app:12345", "default"]);
  // Installed since its last lookup: the next write reads the installation again rather than file as the owner.
  installed["other/web"] = { statuses: "write" };
  expect(await g.call("github_commit_status", status("other/web"))).toMatchObject({ kind: "ok" });
  expect(mutations(g).at(-1)?.headers.authorization).toBe(APP);
  // An issue the App opened is its own to refresh: GitHub names the App that made it.
  const w = g;
  const answer = w.vendor.state.answer;
  w.vendor.state.answer = (r, n) => (r.method === "GET" && path(r) === "/repos/acme/api/issues/9" ? { status: 200, body: { number: 9, html_url: "u", state: "open", labels: [], user: { login: "aidenhq[bot]" }, performed_via_github_app: { id: 12345 }, body: `<!-- plan -->\nold\n\n${SIGNATURE}` } } : answer(r, n));
  expect(await w.call("github_issue_update", { url: "acme/api#9", body: "<!-- plan -->\nnew" })).toMatchObject({ kind: "ok" });
  expect(mutations(w).at(-1)?.headers.authorization).toBe(APP);
}, 60_000);

test("a note the App wrote is still this connection's when GitHub refuses the App read and the read falls back to the sign-in", async () => {
  const installed = { "acme/api": { issues: "write", pull_requests: "write" } };
  g = await world({ app: app({ installed }) });
  const note = { id: 41, body: "<!-- aidenhq-preview-dash -->\nold", issue_url: "https://api.github.com/repos/acme/api/issues/7", user: { login: "aidenhq[bot]" }, performed_via_github_app: { id: 12345 } };
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/installation") return { status: 200, body: { id: 7, permissions: installed["acme/api"] } };
    if (p === "/app") return { status: 200, body: { id: 12345, slug: "aidenhq" } };
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    // GitHub refuses the App's read of a PR's comments (the token is short of pull_requests); the sign-in's read succeeds
    // and names no App.
    if (p === "/repos/acme/api/issues/7/comments" && r.method === "GET") return r.headers.authorization === APP ? { status: 403, body: { message: "Resource not accessible by integration" } } : { status: 200, body: [note] };
    if (p === "/repos/acme/api/issues/comments/41") return { status: 200, body: {} };
    return { status: 201, body: { id: 99 } };
  };
  expect(await g.call("pr_note_put", { repo: "acme/api", number: 7, marker: "aidenhq-preview-dash", body: "**Preview** of `abc`" })).toMatchObject({ kind: "ok" });
  const write = mutations(g).at(-1);
  expect([write?.method, path(write!), write?.headers.authorization]).toEqual(["PATCH", "/repos/acme/api/issues/comments/41", APP]);
  expect(g.vendor.seen.some((r) => r.method === "GET" && path(r) === "/repos/acme/api/issues/7/comments" && r.headers.authorization === OWNER)).toBe(true);
}, 60_000);

test("an issues-only App labels an ordinary issue; a pull request's label still asks pull_requests", async () => {
  const installed = { "acme/api": { issues: "write" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed });
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  await g.setting("github_fleet_org", "acme");
  const before = mutations(g).length;
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "money", evidence: "The fix adds a paid vendor plan." })).toMatchObject({ kind: "ok" });
  const issueLabel = mutations(g).slice(before).at(-1);
  expect([path(issueLabel!), issueLabel?.headers.authorization]).toEqual(["/repos/acme/api/issues/7/labels", APP]);
  // The installation token asks for issues alone: the ordinary issue's route is narrowed.
  expect(g.vendor.seen.filter((r) => path(r) === "/app/installations/7/access_tokens").map((r) => JSON.parse(r.body.toString()))).toContainEqual({ repositories: ["api"], permissions: { issues: "write" } });
  // A pull request is what the route names both permissions for: an issues-only App is not enough, so the owner's sign-in sends it.
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) =>
    r.method === "GET" && path(r) === "/repos/acme/api/issues/7" ? { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/issues/7", title: "t", state: "open", labels: [], pull_request: {} } }
    : r.method === "GET" && path(r) === "/repos/acme/api/labels" ? { status: 200, body: [{ name: "legacy" }] }
    : answer(r, n);
  expect(await g.call("github_issue_update", { repo: "acme/api", number: 7, add_labels: ["legacy"] })).toMatchObject({ kind: "ok" });
  const prLabel = mutations(g).at(-1);
  expect([path(prLabel!), prLabel?.headers.authorization]).toEqual(["/repos/acme/api/issues/7/labels", OWNER]);
}, 60_000);

test("GitHub refusing the App fails the write, and nothing goes as the owner", async () => {
  const installed = { "acme/api": { statuses: "write" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed, write: () => ({ status: 403, body: { message: "Resource not accessible by integration" } }) });
  expect(await g.call("github_commit_status", status("acme/api"))).toMatchObject({ kind: "failed", error: expect.stringContaining("403") });
  expect(mutations(g).map((r) => r.headers.authorization)).toEqual([APP]);
  expect(await g.h.q(`select state, account from core.writes order by created_at offset ${earlier}`)).toEqual([{ state: "failed", account: "app:12345" }]);
}, 60_000);

// A comment goes with no review now; these tests hold it at the review step to change the App between filing and send.
const reviewed = (w: GithubWorld) => w.h.q("update core.tools set review = 'ai' where tool = 'github_issue_comment'");

test("an installation not accepting the permission files as the owner; one removed after filing sends nothing", async () => {
  const clock = { now: Date.now() };
  const installed: Record<string, Record<string, string>> = { "acme/api": { issues: "read" }, "acme/web": { issues: "write", pull_requests: "write" } };
  let armed = false;
  const w = (g = await world({ app: app({ installed, clock }), review: async () => {
    if (!armed) return;
    // Between filing and send: the App is taken off acme/web, and the cached lookup has aged out.
    delete installed["acme/web"];
    clock.now += 11 * 60_000;
  } }));
  answers(w, { installed });
  await reviewed(w);
  expect(await w.call("github_issue_comment", { url: "acme/api#7", body: "Looks fixed." })).toMatchObject({ kind: "ok" });
  armed = true;
  expect(await w.call("github_issue_comment", { url: "acme/web#7", body: "Looks fixed." })).toMatchObject({ kind: "failed", error: expect.stringContaining("no longer covers acme/web") });
  expect(mutations(w).map((r) => [path(r), r.headers.authorization])).toEqual([["/repos/acme/api/issues/7/comments", OWNER]]);
  expect((await w.h.q(`select account, state from core.writes order by created_at offset ${earlier}`))).toEqual([{ account: "default", state: "delivered" }, { account: "app:12345", state: "failed" }]);
}, 60_000);

test("a write filed as one App is never sent as a replacement App", async () => {
  const installed = { "acme/web": { issues: "write", pull_requests: "write" } };
  const secrets: Record<string, string> = {};
  const w = (g = await world({ app: app({ installed, secrets }), review: async () => void (secrets["github-app/app_id"] = "999") }));
  answers(w, { installed });
  await reviewed(w);
  expect(await w.call("github_issue_comment", { url: "acme/web#7", body: "Looks fixed." })).toMatchObject({ kind: "failed", error: expect.stringContaining("replaced") });
  expect(mutations(w)).toEqual([]);
}, 60_000);

test("a write GitHub refuses for a permission the token lacks names what is missing, and the next one is filed as the owner", async () => {
  const installed = { "acme/api": { issues: "write", pull_requests: "write" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed, write: (r) => (r.headers.authorization === APP ? { status: 403, body: { message: "Resource not accessible by integration" } } : { status: 201, body: { id: 1 } }) });
  expect(await g.call("github_issue_comment", { url: "acme/api#7", body: "one" })).toMatchObject({ kind: "failed", error: expect.stringContaining("asked for issues write and pull_requests write on acme/api") });
  // The refusal is remembered: the next write is filed as the owner rather than asking the App again.
  expect(await g.call("github_issue_comment", { url: "acme/api#7", body: "two" })).toMatchObject({ kind: "ok" });
  expect(mutations(g).map((r) => r.headers.authorization)).toEqual([APP, OWNER]);
  expect(await g.h.q(`select state, account from core.writes order by created_at offset ${earlier}`)).toEqual([
    { state: "failed", account: "app:12345" },
    { state: "delivered", account: "default" },
  ]);
}, 60_000);

test("a cached permission refusal falls back for the operation that was refused, not every write with the same permission", async () => {
  const installed = { "acme/api": { issues: "write", metadata: "read" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed, write: (r) => (path(r).endsWith("/assignees") && r.headers.authorization === APP ? { status: 403, body: { message: "Resource not accessible by integration" } } : { status: 201, body: { id: 1 } }) });
  // A pull request's assignee write declares issues alone, yet GitHub refuses an App short of pull requests: the refusal is kept for that write.
  expect(await g.call("pr_assign", { repo: "acme/api", number: 7, login: "zed" })).toMatchObject({ kind: "failed", error: expect.stringContaining("asked for issues write on acme/api") });
  // An issue create declares the same permission but is a different operation: it still goes as the App, which can open it.
  expect(await g.call("github_issue_create", { repo: "acme/api", title: "an issue", body: "text" })).toMatchObject({ kind: "ok" });
  // The refused operation itself is filed as the owner next time.
  expect(await g.call("pr_assign", { repo: "acme/api", number: 7, login: "zed" })).toMatchObject({ kind: "ok" });
  expect(mutations(g).map((r) => [path(r), r.headers.authorization])).toEqual([
    ["/repos/acme/api/issues/7/assignees", APP],
    ["/repos/acme/api/issues", APP],
    ["/repos/acme/api/issues/7/assignees", OWNER],
  ]);
}, 60_000);

test("an App-only connection's cached permission refusal still refuses the write when filed, sending nothing", async () => {
  const installed = { "acme/api": { checks: "write", metadata: "read" } };
  g = await world({ checker: checkerApp({ installed }) });
  checkerAnswers(g, installed);
  const healthy = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (r.method !== "GET" && path(r) === "/repos/acme/api/check-runs" ? { status: 403, body: { message: "Resource not accessible by integration" } } : healthy(r, n));
  const run = { repo: "acme/api", sha: SHA, name: "aidenhq/approval-holds", conclusion: "success", title: "ok", summary: "fine" };
  expect(await asChecker(g, "checker_check_run", run)).toMatchObject({ kind: "failed", error: expect.stringContaining("403") });
  const sent = mutations(g).length;
  expect(await asChecker(g, "checker_check_run", { ...run, conclusion: null })).toMatchObject({ kind: "refused", code: "app_lacks", why: expect.stringContaining("on acme/api") });
  expect(mutations(g).length).toBe(sent);
}, 60_000);

test("a cached permission refusal with no owner credential names the connection's missing sign-in, not app_lacks", async () => {
  const installed = { "acme/api": { issues: "write", pull_requests: "write" } };
  g = await world({ app: app({ installed }), credentials: {} }, "no-owner");
  answers(g, { installed, write: () => ({ status: 403, body: { message: "Resource not accessible by integration" } }) });
  expect(await g.call("github_issue_comment", { url: "acme/api#7", body: "one" })).toMatchObject({ kind: "failed", error: expect.stringContaining("asked for issues write and pull_requests write on acme/api") });
  const sent = mutations(g).length;
  expect(await g.call("github_issue_comment", { url: "acme/api#7", body: "two" })).toMatchObject({ kind: "failed", error: expect.stringContaining("has no credential for account default: connect it in Settings → Connections") });
  expect(mutations(g).length).toBe(sent);
}, 60_000);

test("a broken App refuses the write when it is filed; nothing is sent", async () => {
  g = await world({ app: app({ installed: {}, key: "not a key" }) });
  answers(g, { installed: {} });
  expect(await g.call("github_commit_status", status("acme/api"))).toMatchObject({ kind: "refused", code: "app_broken" });
  expect(mutations(g)).toEqual([]);
}, 60_000);

test("an organization's single sign-on is one need, told once, cleared by the sign-in's next answer from it", async () => {
  g = await world();
  let mode: "sso" | "partial" | "ok" = "sso";
  g.vendor.state.answer = (r) => {
    if (!path(r).startsWith("/repos/corp/")) return { status: 200, body: {} };
    if (mode !== "sso" && path(r).endsWith("/comments")) return { status: 200, body: [] };
    if (mode === "sso") return { status: 403, body: { message: "Resource protected by organization SAML enforcement." }, headers: { "x-github-sso": "required; url=https://github.com/orgs/corp/sso?authorization_request=abc" } };
    return { status: 200, body: { number: 3, html_url: "https://github.com/corp/secret/issues/3", title: "t", state: "open", labels: [], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", comments: 0 }, headers: mode === "partial" ? { "x-github-sso": "partial-results; organizations=1" } : {} };
  };
  const row = async () => (await g!.h.q("select status, lines from core.connections where name = $1", [CONN]))[0];
  const told = async () => (await g!.h.q("select body from events.log where workspace_id = $1 and kind = 'notice.owner' and source = 'connections'", [g!.h.ws])).map((e) => e.body);
  for (let i = 0; i < 2; i++) expect(await g.call("github_issue_read", { url: "corp/secret#3" })).toMatchObject({ kind: "failed" });
  expect(await row()).toEqual({ status: "connected", lines: [expect.objectContaining({ key: "sso:corp", label: "corp", state: "warn", hint: "https://github.com/orgs/corp/sso" })] });
  expect(await told()).toEqual([expect.objectContaining({ text: expect.stringContaining("the corp organization needs you to authorize single sign-on") })]);
  mode = "partial";
  await g.call("github_issue_read", { url: "corp/secret#3" });
  expect((await row())?.lines).toHaveLength(1);
  mode = "ok";
  await g.call("github_issue_read", { url: "corp/secret#3" });
  await until("the need to clear", async () => ((await row())?.lines === null ? true : undefined), 10_000);
  expect(await row()).toEqual({ status: "connected", lines: null });
  expect(await told()).toHaveLength(1);
}, 60_000);

// The checker App (the approval-carry module's identity): a second App behind an App-only connection. Reads and writes go as it
// or are refused; the owner's sign-in is never used, and the install's App is not borrowed.
const CHECKER = "Bearer checker-token";
const checkerApp = (o: { installed: Record<string, Record<string, string>>; id?: string; key?: string }) => (api: string) => {
  const secrets: Record<string, string> = { "secrets/github/github_checker_app_id": o.id ?? "777", "secrets/github/github_checker_app_key": o.key ?? KEY };
  return githubCodeHost((n) => secrets[n], { api, fetchImpl: fetch, names: { id: "secrets/github/github_checker_app_id", key: "secrets/github/github_checker_app_key", label: "GitHub checker App" } }).app;
};
function checkerAnswers(w: GithubWorld, installed: Record<string, Record<string, string>>) {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    const inst = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(p)?.[1];
    if (inst) return installed[inst] ? { status: 200, body: { id: 7, permissions: installed[inst] } } : { status: 404, body: { message: "Not Found" } };
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "checker-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (r.method !== "GET") return { status: 201, body: { id: 1 } };
    return { status: 200, body: { state: "open", merged: false, head: { sha: SHA, ref: "f" }, base: { sha: "c".repeat(40), ref: "main" }, title: "t", body: "b", draft: false } };
  };
}
const asChecker = (w: GithubWorld, tool: string, args: unknown) => w.call(tool, args, "github_checker");

test("a checker connection's read goes as the checker App, never as the owner or the install's App", async () => {
  const installed = { "acme/api": { pull_requests: "read", metadata: "read" } };
  g = await world({ app: app({ installed }), checker: checkerApp({ installed }) });
  checkerAnswers(g, installed);
  expect(await asChecker(g, "checker_pr", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { head: SHA, base_ref: "main", state: "OPEN" } });
  expect(g.vendor.seen.find((r) => path(r) === "/repos/acme/api/pulls/7")?.headers.authorization).toBe(CHECKER);
}, 60_000);

test("a checker connection never falls back to the owner: a repo the App is not on, and an App not set up, are refused", async () => {
  const installed = { "acme/api": { pull_requests: "read" } };
  g = await world({ checker: checkerApp({ installed }) });
  checkerAnswers(g, installed);
  const refused = await asChecker(g, "checker_pr", { repo: "other/web", number: 1 });
  expect(refused).toMatchObject({ kind: "failed", error: expect.stringContaining("app_required") });
  expect(g.vendor.seen.filter((r) => path(r).startsWith("/repos/other/web/pulls")).length).toBe(0);
  g = await world({});
  checkerAnswers(g, installed);
  expect(await asChecker(g, "checker_pr", { repo: "acme/api", number: 1 })).toMatchObject({ kind: "failed", error: expect.stringContaining("app_required") });
  expect(g.vendor.seen.some((r) => r.headers.authorization === OWNER && path(r).startsWith("/repos/acme/api/pulls"))).toBe(false);
}, 60_000);

test("a checker write binds to the checker App when filed, and a repo it is not installed on is refused when filed", async () => {
  const installed = { "acme/api": { checks: "write", metadata: "read" } };
  g = await world({ checker: checkerApp({ installed }) });
  checkerAnswers(g, installed);
  const run = { repo: "acme/api", sha: SHA, name: "aidenhq/approval-holds", conclusion: "success", title: "ok", summary: "fine" };
  expect(await asChecker(g, "checker_check_run", run)).toMatchObject({ kind: "ok" });
  const sent = mutations(g).at(-1);
  expect([path(sent!), sent?.headers.authorization]).toEqual(["/repos/acme/api/check-runs", CHECKER]);
  expect(JSON.parse(sent!.body.toString())).toMatchObject({ name: "aidenhq/approval-holds", head_sha: SHA, status: "completed", conclusion: "success", output: { title: "ok", summary: "fine" } });
  expect((await g.h.q("select account from core.writes order by created_at desc limit 1"))[0]?.account).toBe("app:777");
  expect(await asChecker(g, "checker_check_run", { ...run, conclusion: null })).toMatchObject({ kind: "ok" });
  expect(JSON.parse(mutations(g).at(-1)!.body.toString())).toMatchObject({ status: "in_progress" });
  // No installation on the repo: refused when filed, nothing sent.
  const before = mutations(g).length;
  expect(await asChecker(g, "checker_check_run", { ...run, repo: "acme/web" })).toMatchObject({ kind: "refused", code: "app_required" });
  expect(mutations(g).length).toBe(before);
}, 60_000);

// The checker App's id and key pasted in the setup flow are the ones the kernel mints from; a private key pasted on one line (a
// single-line box took its line breaks out) still signs.
for (const [name, key] of [["as pasted", KEY], ["on one line", KEY.trim().replace(/\n/g, " ")]] as const)
  test(`the checker App's id and key, ${name}, are the ones the kernel mints from`, async () => {
    g = await world({});
    checkerAnswers(g, { "acme/api": { checks: "write", metadata: "read" } });
    expect(await g.h.host.secrets.ownerSave("github", "github_checker_app_id", "123456")).toEqual({ ok: true });
    expect(await g.h.host.secrets.ownerSave("github", "github_checker_app_key", key)).toEqual({ ok: true });
    const { vault } = g.h.vault;
    const mints = installApps(githubCodeHost((n) => vault.get(n), { api: g.vendor.url }).app, vault, { api: g.vendor.url });
    expect(await mints.checker?.token("acme/api", { checks: "write" })).toEqual({ token: "checker-token", app: "123456" });
    // The install's own App is not set up here, and is not the checker.
    expect(await mints.install?.token("acme/api", { checks: "write" })).toBeUndefined();
  });

test("a direct merge asks for workflows only when its PR changes one: an installation short of it still merges the rest as the App", async () => {
  const installed: Record<string, Record<string, string>> = { "acme/api": { contents: "write", metadata: "read" } };
  const clock = { now: Date.now() };
  let files: { filename: string; status: string; previous_filename?: string }[] = [{ filename: "src/index.ts", status: "modified" }];
  g = await pool("merge", {
    app: app({ installed, clock }),
    publish: { listed: () => true },
    stubs: { reviewer: { manifest: "worker: { entry: src/main.ts }\nprovides: [review_gate]", main: `export default { ops: { review: (rest) => { if (rest !== "gate") throw new Error("no review op " + rest); return { verdict: "pass", reasons: [] }; } } };` } },
  });
  const state = {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        squashMergeAllowed: true,
        pullRequest: {
          number: 7,
          state: "OPEN",
          headRefOid: SHA,
          baseRefName: "main",
          isInMergeQueue: false,
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          labels: { nodes: [] },
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", databaseId: 1, name: "ci-required", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-09T10:00:00Z", completedAt: "2026-12-09T10:05:00Z" }] } } } }] },
        },
      },
    },
  };
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/installation") return { status: 200, body: { id: 7, permissions: installed["acme/api"] } };
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    // The changed files ride the merge state: GraphQL names a rename's destination, and the REST list below its source.
    if (p === "/graphql") {
      const pullRequest = {
        ...state.data.repository.pullRequest,
        files: { pageInfo: { hasNextPage: false }, nodes: files.map((f) => ({ path: f.filename, changeType: f.status.toUpperCase() })) },
      };
      return { status: 200, body: { ...state, data: { ...state.data, repository: { ...state.data.repository, pullRequest } } } };
    }
    if (r.method === "GET" && p === "/repos/acme/api/pulls/7/files") return { status: 200, body: files };
    if (r.method === "PUT" && p === "/repos/acme/api/pulls/7/merge") return { status: 200, body: { merged: true, sha: SHA } };
    return { status: 404, body: {} };
  };
  const mints = () => g!.vendor.seen.filter((r) => path(r) === "/app/installations/7/access_tokens").map((r) => JSON.parse(r.body.toString()).permissions);
  const account = async () => (await g!.h.q("select account from core.writes order by created_at desc limit 1"))[0]?.account;
  // A PR that changes no workflow: the App merges it, asking contents alone.
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "ok", result: { merged: true, sha: SHA } });
  expect([path(mutations(g).at(-1)!), mutations(g).at(-1)?.headers.authorization]).toEqual(["/repos/acme/api/pulls/7/merge", APP]);
  expect(await account()).toBe("app:12345");
  expect(mints()).toEqual([{ contents: "write" }]);
  // The same installation, a PR that changes .github/workflows/: filed as the owner, whose sign-in holds the workflow scope.
  files = [{ filename: ".github/workflows/ci.yml", status: "modified" }];
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "ok" });
  expect([path(mutations(g).at(-1)!), mutations(g).at(-1)?.headers.authorization]).toEqual(["/repos/acme/api/pulls/7/merge", OWNER]);
  expect(await account()).toBe("default");
  // The installation accepts workflows: that merge is the App's, asking exactly contents and workflows.
  installed["acme/api"] = { contents: "write", metadata: "read", workflows: "write" };
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "ok" });
  expect([path(mutations(g).at(-1)!), mutations(g).at(-1)?.headers.authorization]).toEqual(["/repos/acme/api/pulls/7/merge", APP]);
  expect(await account()).toBe("app:12345");
  expect(mints()).toEqual([{ contents: "write" }, { contents: "write", workflows: "write" }]);
  // A rename out of .github/workflows/ (its previous path) still asks workflows.
  clock.now += 11 * 60_000;
  installed["acme/api"] = { contents: "write", metadata: "read" };
  files = [{ filename: "docs/ci.md", status: "renamed", previous_filename: ".github/workflows/ci.yml" }];
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "ok" });
  expect(mutations(g).at(-1)?.headers.authorization).toBe(OWNER);
  // A list cut at GitHub's 3,000 (30 pages of 100 with no workflow) may hide one: workflows is asked.
  files = Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified" }));
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "ok" });
  expect(mutations(g).at(-1)?.headers.authorization).toBe(OWNER);
  // A files read that fails refuses the merge at filing: an outage never files it as the owner.
  const merged = mutations(g).filter((r) => path(r) === "/repos/acme/api/pulls/7/merge").length;
  const healthy = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (r.method === "GET" && path(r) === "/repos/acme/api/pulls/7/files" ? { status: 503, body: { message: "Server Error" } } : healthy(r, n));
  expect(await g.call("pr_merge", { repo: "acme/api", number: 7, head: SHA })).toMatchObject({ kind: "refused", code: "plan_failed", why: expect.stringContaining("could not read acme/api#7's changed files") });
  expect(mutations(g).filter((r) => path(r) === "/repos/acme/api/pulls/7/merge")).toHaveLength(merged);
}, 60_000);

test("a repo the owner listed in github_human_repos takes writes as his sign-in, unsigned, though the App is installed; others stay the App's, signed", async () => {
  const installed = { "acme/api": { issues: "write", pull_requests: "write" }, "acme/web": { issues: "write", pull_requests: "write" } };
  g = await world({ app: app({ installed }) });
  answers(g, { installed });
  await g.setting("github_human_repos", ["Acme/API"]);
  expect(await g.call("github_issue_comment", { url: "acme/api#7", body: "Looks fixed." })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_comment", { url: "acme/web#7", body: "Looks fixed." })).toMatchObject({ kind: "ok" });
  const [listed, other] = mutations(g).slice(-2);
  expect([path(listed!), listed?.headers.authorization, JSON.parse(listed?.body.toString() ?? "{}").body]).toEqual(["/repos/acme/api/issues/7/comments", OWNER, "Looks fixed."]);
  expect([path(other!), other?.headers.authorization, JSON.parse(other?.body.toString() ?? "{}").body]).toEqual(["/repos/acme/web/issues/7/comments", APP, `Looks fixed.\n\n${SIGNATURE}`]);
  // The write record still names the agent that made it; the listed one is recorded as signed with no signature.
  const rows = await g.h.q(`select account, agent_id is not null as agent, signed from core.writes order by created_at offset ${earlier}`);
  expect(rows.map((r) => [r.account, r.agent, r.signed?.signature])).toEqual([["default", true, ""], ["app:12345", true, SIGNATURE]]);
  await g.setting("github_human_repos", []);
}, 60_000);
