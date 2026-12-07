import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { githubCodeHost } from "../../src/sandbox/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { CONN, githubWorld, type GithubWorld } from "../github-world.ts";
import { until } from "../until.ts";

// Who GitHub hears from (docs/design/github-identity.md): the install's App where it is installed with the permission a
// request needs, bound when a write is filed and never swapped for the owner's sign-in afterwards; and an organization that
// refuses the sign-in is a need the owner is told about once. Synthetic data only, against a fake GitHub.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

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
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (r.method !== "GET") return o.write?.(r) ?? { status: 201, body: { id: 1 } };
    if (p.endsWith("/comments")) return { status: 200, body: [] };
    return { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/issues/7", title: "t", state: "open", labels: [], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", comments: 0 } };
  };
}
const status = (repo: string) => ({ repo, sha: SHA, context: "aidenhq/review", state: "success", description: "passed" });

test("a write on a repo the App covers is filed and sent as the App, a read too; elsewhere the owner's sign-in", async () => {
  const installed: Record<string, Record<string, string>> = { "acme/api": { statuses: "write", issues: "write", metadata: "read" } };
  g = await githubWorld({ app: app({ installed }) });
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
  expect((await g.h.q("select tool, account from core.writes order by created_at")).map((w) => w.account)).toEqual(["app:12345", "default"]);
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

test("GitHub refusing the App fails the write, and nothing goes as the owner", async () => {
  const installed = { "acme/api": { statuses: "write" } };
  g = await githubWorld({ app: app({ installed }) });
  answers(g, { installed, write: () => ({ status: 403, body: { message: "Resource not accessible by integration" } }) });
  expect(await g.call("github_commit_status", status("acme/api"))).toMatchObject({ kind: "failed", error: expect.stringContaining("403") });
  expect(mutations(g).map((r) => r.headers.authorization)).toEqual([APP]);
  expect(await g.h.q("select state, account from core.writes")).toEqual([{ state: "failed", account: "app:12345" }]);
}, 60_000);

// A comment goes with no review now; these tests hold it at the review step to change the App between filing and send.
const reviewed = (w: GithubWorld) => w.h.q("update core.tools set review = 'ai' where tool = 'github_issue_comment'");

test("an installation not accepting the permission files as the owner; one removed after filing sends nothing", async () => {
  const clock = { now: Date.now() };
  const installed: Record<string, Record<string, string>> = { "acme/api": { issues: "read" }, "acme/web": { issues: "write" } };
  let armed = false;
  const w = (g = await githubWorld({ app: app({ installed, clock }), review: async () => {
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
  expect((await w.h.q("select account, state from core.writes order by created_at"))).toEqual([{ account: "default", state: "delivered" }, { account: "app:12345", state: "failed" }]);
}, 60_000);

test("a write filed as one App is never sent as a replacement App", async () => {
  const installed = { "acme/web": { issues: "write" } };
  const secrets: Record<string, string> = {};
  const w = (g = await githubWorld({ app: app({ installed, secrets }), review: async () => void (secrets["github-app/app_id"] = "999") }));
  answers(w, { installed });
  await reviewed(w);
  expect(await w.call("github_issue_comment", { url: "acme/web#7", body: "Looks fixed." })).toMatchObject({ kind: "failed", error: expect.stringContaining("replaced") });
  expect(mutations(w)).toEqual([]);
}, 60_000);

test("a broken App refuses the write when it is filed; nothing is sent", async () => {
  g = await githubWorld({ app: app({ installed: {}, key: "not a key" }) });
  answers(g, { installed: {} });
  expect(await g.call("github_commit_status", status("acme/api"))).toMatchObject({ kind: "refused", code: "app_broken" });
  expect(mutations(g)).toEqual([]);
}, 60_000);

test("an organization's single sign-on is one need, told once, cleared by the sign-in's next answer from it", async () => {
  g = await githubWorld();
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
