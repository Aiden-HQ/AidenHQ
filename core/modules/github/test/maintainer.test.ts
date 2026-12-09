import { afterAll, expect, test } from "bun:test";
import type { AppMint } from "../../../src/modhost/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { githubPool, type GithubWorld } from "../../../test/github-world.ts";

// The Maintainer's label trust against a fake GitHub: the fleet's own App bot login is the fleet's word on an issue, and
// every guard around it stays (never a pull request, never agent-build, never another bot or a human stranger).

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = githubPool();
afterAll(() => pool.closeAll(), 30_000);

const APP = { id: "12345", login: "acme-automation[bot]" };
const mint = (o: { identity?: { id: string; login: string }; fail?: Error } = {}): AppMint => ({
  token: async () => undefined,
  forget() {},
  identity: async () => {
    if (o.fail) throw o.fail;
    return o.identity ?? APP;
  },
});
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const writes = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");
const labeled = (label: string, login: string, app?: { id: number; slug: string }) => ({
  event: "labeled",
  label: { name: label },
  actor: { login },
  performed_via_github_app: app ?? null,
  created_at: "2026-12-01T00:00:00Z",
});
const issue = (o: { labels?: string[]; pr?: boolean } = {}) => ({
  number: 7,
  title: "Bug",
  html_url: "https://github.com/acme/api/issues/7",
  state: "open",
  updated_at: "2026-12-01T00:00:00Z",
  labels: (o.labels ?? ["agent-fix"]).map((name) => ({ name })),
  ...(o.pr ? { pull_request: {} } : {}),
});
const serve = (w: GithubWorld, o: { timeline: unknown[]; issue?: ReturnType<typeof issue>; permission?: { status: number; body: unknown } }) => {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/issues/7/timeline") return { status: 200, body: o.timeline };
    if (p === "/repos/acme/api/issues/7" && r.method === "GET") return { status: 200, body: o.issue ?? issue() };
    if (p === "/repos/acme/api/issues/7" && r.method === "PATCH") return { status: 200, body: { ...issue(), state: "closed" } };
    if (p === "/repos/acme/api/issues/7/comments" && r.method === "POST") return { status: 201, body: { id: 1 } };
    if (p === "/repos/acme/api/issues/7/labels/agent-fix" && r.method === "DELETE") return { status: 200, body: {} };
    if (/\/collaborators\/[^/]+\/permission$/.test(p)) return o.permission ?? { status: 404, body: {} };
    return { status: 200, body: {} };
  };
};
const maintained = async () => {
  await g!.setting("maintainer_repos", { repos: ["acme/api"] });
};

test("a pull request takes the legacy label and no other; an issue never takes it", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [], issue: issue({ pr: true, labels: [] }) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "legacy" })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "agent-fix" })).toMatchObject({ kind: "refused", why: expect.stringContaining("only the legacy label") });
  expect(writes(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/api/issues/7/labels"]);
  serve(g, { timeline: [], issue: issue({ labels: [] }) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "legacy" })).toMatchObject({ kind: "refused", why: expect.stringContaining("is an issue") });
});

test("the App's bot login with no performed_via_github_app is trusted, so comment, label removal and state go through", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", APP.login)] });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, app_id: null, trusted: true }] } });
  expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "A real bug; triaged." })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "remove" })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed", reason: "completed" })).toMatchObject({ kind: "ok" });
  expect(writes(g).map((r) => `${r.method} ${path(r)}`)).toEqual([
    "POST /repos/acme/api/issues/7/comments",
    "DELETE /repos/acme/api/issues/7/labels/agent-fix",
    "PATCH /repos/acme/api/issues/7",
  ]);
});

test("a pull request without the fix label refuses the issue-only label and state writes, while a comment still goes through", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [], issue: issue({ pr: true, labels: [] }) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add" })).toMatchObject({ kind: "refused", why: expect.stringContaining("pull request") });
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed" })).toMatchObject({ kind: "refused", why: expect.stringContaining("pull request") });
  expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "A comment on the PR is fine." })).toMatchObject({ kind: "ok" });
  expect(writes(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/api/issues/7/comments"]);
});

test("a label attributed to the App by performed_via_github_app.id is trusted too", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", "some-bot[bot]", { id: 12345, slug: "acme-automation" })] });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ app_id: 12345, trusted: true }] } });
});

test("the same bot login on a pull request is untrusted, so every write refuses", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: issue({ pr: true }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
  for (const [tool, args] of [
    ["github_issue_comment", { repo: "acme/api", number: 7, body: "hello" }],
    ["github_issue_state", { repo: "acme/api", number: 7, state: "closed" }],
  ] as const) expect(await g.call(tool, args)).toMatchObject({ kind: "refused", why: expect.stringContaining("untrusted") });
  expect(writes(g)).toEqual([]);
});

test("agent-build from the App's bot login is untrusted", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-build", APP.login)], issue: issue({ labels: ["agent-build"] }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7, label: "agent-build" })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
});

test("a human stranger stays untrusted with the App configured", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", "stranger")], permission: { status: 404, body: {} } });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: "stranger", trusted: false }] } });
  expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "hello" })).toMatchObject({ kind: "refused", why: expect.stringContaining("untrusted") });
});

test("the App's bot login matches case-insensitively; another bot's label stays untrusted", async () => {
  g = await pool.get("wea158f", { app: () => mint() });
  await maintained();
  serve(g, {
    timeline: [
      labeled("agent-fix", "ACME-AUTOMATION[BOT]"),
      labeled("agent-fix", "other-app[bot]", { id: 999, slug: "other-app" }),
    ],
  });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({
    kind: "ok",
    result: { events: [{ actor: "ACME-AUTOMATION[BOT]", trusted: true }, { actor: "other-app[bot]", trusted: false }] },
  });
});

test("a failed App identity read throws instead of trusting or reading as untrusted", async () => {
  g = await pool.get("w06d95d", { app: () => mint({ fail: new Error("couldn't read the App") }) });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", APP.login)] });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "failed", error: expect.stringContaining("couldn't read the App") });
});

test("agent-build and pull requests refuse a bot label without consulting the App identity", async () => {
  g = await pool.get("w06d95d", { app: () => mint({ fail: new Error("couldn't read the App") }) });
  await maintained();
  serve(g, { timeline: [labeled("agent-build", APP.login)], issue: issue({ labels: ["agent-build"] }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7, label: "agent-build" })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: issue({ pr: true }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
});
