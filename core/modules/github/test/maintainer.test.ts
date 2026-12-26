import { expect, test } from "bun:test";
import { Kind, parse, type SelectionSetNode } from "graphql";
import { z } from "@aidenhq/core-sdk";
import type { AppMint } from "../../../src/modhost/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// The Maintainer's label trust against a fake GitHub: the fleet's own App bot login is the fleet's word on an issue, and
// every guard around it stays (never a pull request, never agent-build, never another bot or a human stranger).

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const APP = { id: "12345", login: "acme-automation[bot]" };
const mint = (o: { identity?: { id: string; login: string }; fail?: Error; installed?: boolean } = {}) => (api: string): AppMint => ({
  api,
  token: async () => (o.installed ? { token: "app-token", app: "12345" } : undefined),
  forget() {},
  identity: async () => {
    if (o.fail) throw o.fail;
    return o.identity ?? APP;
  },
});
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const writes = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");
const jsonOf = (r: Seen) => JSON.parse(r.body.toString("utf8") || "null") as Record<string, unknown>;
const mutations = (w: GithubWorld) => writes(w).filter((r) => path(r) !== "/graphql" || String(jsonOf(r).query).startsWith("mutation"));
const fieldNamed = (set: SelectionSetNode, name: string): SelectionSetNode => {
  const field = set.selections.find((s) => s.kind === Kind.FIELD && s.name.value === name);
  if (field?.kind !== Kind.FIELD || !field.selectionSet) throw new Error(`no selection for ${name}`);
  return field.selectionSet;
};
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
  // acme is the install's own org: the escalation gate asks the owner only about its repos.
  await g!.setting("github_fleet_org", "acme");
};

test("a pull request takes no label here", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serve(g, { timeline: [], issue: issue({ pr: true, labels: [] }) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "agent-fix" })).toMatchObject({ kind: "refused", why: expect.stringContaining("is a pull request") });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "legacy" })).toMatchObject({ kind: "refused", why: expect.stringContaining("only the") });
  expect(writes(g)).toEqual([]);
});

test("the App's bot login with no performed_via_github_app is trusted, so comment, label removal and state go through", async () => {
  g = await pool("wea158f", { app: mint() });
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

test("reopening a closed issue replaces its Done status when the actor can choose one", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const closed = { ...issue(), state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" } };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => {
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true, viewerCanReopen: true } } } } };
    return path(r) === "/repos/acme/api/issues/7" && r.method === "PATCH" ? { status: 200, body: { ...closed, state: "open", state_reason: "reopened" } } : answer(r, n);
  };
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "ok" });
  const gql = writes(g).find((r) => path(r) === "/graphql");
  expect(gql).toBeDefined();
  const query = String((JSON.parse(String(gql?.body)) as { query?: unknown }).query ?? ""); // as: a fake vendor's request body, read back by the assertions
  const op = parse(query).definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (!op || op.kind !== Kind.OPERATION_DEFINITION) throw new Error("issue_status is not a query");
  const selected = fieldNamed(fieldNamed(op.selectionSet, "repository"), "issue").selections.map((s) => (s.kind === Kind.FIELD ? s.name.value : s.kind));
  expect(selected).toEqual(["viewerCanSetStatus", "viewerCanReopen"]);
  const patch = writes(g).find((r) => r.method === "PATCH" && path(r) === "/repos/acme/api/issues/7");
  expect(JSON.parse(String(patch?.body))).toEqual({ status: "Backlog" });
});

test("an issue author without triage reopens a Done issue with GitHub's GraphQL reopenIssue", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const closed = { ...issue(), node_id: "I_7", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" } };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => {
    if (path(r) === "/graphql" && String(jsonOf(r).query).startsWith("mutation")) return { status: 200, body: { data: { reopenIssue: { issue: { id: "I_7", state: "OPEN" } } } } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: true } } } } };
    return answer(r, n);
  };
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "ok" });
  expect(mutations(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /graphql"]);
  expect(jsonOf(mutations(g)[0]!).variables).toEqual({ issueId: "I_7" });
  expect(String(jsonOf(mutations(g)[0]!).query)).toContain("reopenIssue(input: { issueId: $issueId })");
});

test("an account that can neither choose a status nor reopen a Done issue is refused with nothing sent", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const closed = { ...issue(), node_id: "I_7", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" } };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => {
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } } } };
    return answer(r, n);
  };
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "refused", why: expect.stringContaining("cannot reopen #7") });
  expect(mutations(g)).toEqual([]);
});

test("a status-null issue still reopens with the state-only PATCH", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const closed = { ...issue(), node_id: "I_7", state: "closed", state_reason: "completed", status: null };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (path(r) === "/repos/acme/api/issues/7" && r.method === "PATCH" ? { status: 200, body: { ...closed, state: "open", state_reason: "reopened" } } : answer(r, n));
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "ok" });
  const patch = mutations(g).find((r) => r.method === "PATCH" && path(r) === "/repos/acme/api/issues/7");
  expect(jsonOf(patch!)).toEqual({ state: "open", state_reason: "reopened" });
  expect(writes(g).some((r) => path(r) === "/graphql")).toBe(false);
});

test("a write the App covers replaces the status without asking the sign-in", async () => {
  g = await pool("wea158f-app", { app: mint({ installed: true }) });
  await maintained();
  const closed = { ...issue(), state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" } };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (path(r) === "/repos/acme/api/issues/7" && r.method === "PATCH" ? { status: 200, body: { ...closed, state: "open", state_reason: "reopened" } } : answer(r, n));
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "ok" });
  expect(writes(g).some((r) => path(r) === "/graphql")).toBe(false);
  const patch = writes(g).find((r) => r.method === "PATCH" && path(r) === "/repos/acme/api/issues/7");
  expect(JSON.parse(String(patch?.body))).toEqual({ status: "Backlog" });
  expect(patch?.headers.authorization).toBe("Bearer app-token");
});

test("a repo whose writes go as the sign-in asks the sign-in's triage even when the App reads it", async () => {
  g = await pool("wea158f-app", { app: mint({ installed: true }) });
  await maintained();
  await g.setting("github_human_repos", ["acme/api"]);
  const closed = { ...issue(), node_id: "I_7", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" } };
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: closed });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => {
    if (path(r) === "/graphql" && String(jsonOf(r).query).startsWith("mutation")) return { status: 200, body: { data: { reopenIssue: { issue: { id: "I_7", state: "OPEN" } } } } };
    if (path(r) === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: true } } } } };
    return answer(r, n);
  };
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open" })).toMatchObject({ kind: "ok" });
  const reopen = mutations(g).find((r) => path(r) === "/graphql");
  expect(jsonOf(reopen!).variables).toEqual({ issueId: "I_7" });
  expect(reopen?.headers.authorization).toBe("Bearer token-gh");
});

test("a pull request without the fix label refuses the issue-only label and state writes, while a comment still goes through", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serve(g, { timeline: [], issue: issue({ pr: true, labels: [] }) });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add" })).toMatchObject({ kind: "refused", why: expect.stringContaining("pull request") });
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed" })).toMatchObject({ kind: "refused", why: expect.stringContaining("pull request") });
  expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "A comment on the PR is fine." })).toMatchObject({ kind: "ok" });
  expect(writes(g).map((r) => `${r.method} ${path(r)}`)).toEqual(["POST /repos/acme/api/issues/7/comments"]);
});

test("the same bot login on a pull request is untrusted, so every write refuses", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: issue({ pr: true }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
  for (const [tool, args] of [
    ["github_issue_comment", { repo: "acme/api", number: 7, body: "hello" }],
    ["github_issue_state", { repo: "acme/api", number: 7, state: "closed" }],
  ] as const) expect(await g.call(tool, args)).toMatchObject({ kind: "refused", why: expect.stringContaining("untrusted") });
  expect(writes(g)).toEqual([]);
});

// Who a label counts from, read on the timeline: the App's own bot login, or an event the App performed, is the fleet's word and
// only on an issue's agent-fix; another bot, a stranger, any label on a pull request and agent-build are never.
const TRUST: { name: string; timeline: unknown[]; issue?: ReturnType<typeof issue>; label?: string; events: object[]; refusesComment?: true }[] = [
  { name: "a label attributed to the App by performed_via_github_app.id is trusted", timeline: [labeled("agent-fix", "some-bot[bot]", { id: 12345, slug: "acme-automation" })], events: [{ app_id: 12345, trusted: true }] },
  { name: "agent-build from the App's bot login is untrusted", timeline: [labeled("agent-build", APP.login)], issue: issue({ labels: ["agent-build"] }), label: "agent-build", events: [{ actor: APP.login, trusted: false }] },
  { name: "a human stranger stays untrusted with the App configured", timeline: [labeled("agent-fix", "stranger")], events: [{ actor: "stranger", trusted: false }], refusesComment: true },
  { name: "the App's bot login matches case-insensitively; another bot's label stays untrusted", timeline: [labeled("agent-fix", "ACME-AUTOMATION[BOT]"), labeled("agent-fix", "other-app[bot]", { id: 999, slug: "other-app" })], events: [{ actor: "ACME-AUTOMATION[BOT]", trusted: true }, { actor: "other-app[bot]", trusted: false }] },
];
test.each(TRUST)("label trust: $name", async ({ timeline, issue: on, label, events, refusesComment }) => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serve(g, { timeline, ...(on ? { issue: on } : {}) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7, ...(label ? { label } : {}) })).toMatchObject({ kind: "ok", result: { events } });
  if (refusesComment) expect(await g.call("github_issue_comment", { repo: "acme/api", number: 7, body: "hello" })).toMatchObject({ kind: "refused", why: expect.stringContaining("untrusted") });
});

test("github_label_events says whether the number is a pull request's", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serve(g, { timeline: [], issue: issue({ pr: true, labels: [] }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { pull_request: true, events: [] } });
  // A trusted human's agent-build on a pull request is never trusted (its edit time is an issue's): the read still answers.
  serve(g, { timeline: [labeled("agent-build", "owner")], issue: issue({ pr: true }), permission: { status: 200, body: { permission: "admin", role_name: "admin" } } });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { pull_request: true, events: [{ label: "agent-build", trusted: false }] } });
  serve(g, { timeline: [], issue: issue({ labels: [] }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { pull_request: false, state: "open" } });
});

// An App identity that can't be read is an error, never trust or distrust; agent-build and pull requests decide without asking it.
test("a failed App identity read throws; a label that is untrusted whatever the App is never asks it", async () => {
  g = await pool("w06d95d", { app: mint({ fail: new Error("couldn't read the App") }) });
  await maintained();
  serve(g, { timeline: [labeled("agent-fix", APP.login)] });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "failed", error: expect.stringContaining("couldn't read the App") });
  serve(g, { timeline: [labeled("agent-build", APP.login)], issue: issue({ labels: ["agent-build"] }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7, label: "agent-build" })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
  serve(g, { timeline: [labeled("agent-fix", APP.login)], issue: issue({ pr: true }) });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: APP.login, trusted: false }] } });
});

// The verdict: one call, the repo's settings decide the writes, the code writes the citation line and the marker.
const OLD = "2026-11-01T00:00:00Z";
const serveVerdict = (w: GithubWorld, o: { labels?: string[]; timeline?: unknown[]; comments?: unknown[]; updated?: string; longTimeline?: boolean; pulls?: unknown[]; user?: { status: number; body: unknown } }) => {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/issues/7/timeline") return { status: 200, body: o.longTimeline ? Array.from({ length: 100 }, () => ({ event: "commented" })) : (o.timeline ?? []) };
    if (p === "/repos/acme/api/issues/7" && r.method === "GET") return { status: 200, body: { ...issue({ labels: o.labels ?? [] }), updated_at: o.updated ?? OLD, comments: (o.comments ?? []).length } };
    if (p === "/repos/acme/api/issues/7/comments" && r.method === "GET") return { status: 200, body: o.comments ?? [] };
    if (p === "/user") return o.user ?? { status: 200, body: { login: "owner" } };
    if (p === "/repos/acme/api/pulls") return { status: 200, body: o.pulls ?? [] };
    if (/\/collaborators\/[^/]+\/permission$/.test(p)) return { status: 200, body: { role_name: "admin" } };
    return { status: 200, body: {} };
  };
};
const posted = (w: GithubWorld) => writes(w).map((r) => `${r.method} ${path(r)}`);
const firstBody = (w: GithubWorld) => String((JSON.parse(writes(w)[0]?.body.toString("utf8") ?? "{}") as { body?: string }).body ?? "");

test("a duplicate verdict takes the repo's action: the citation line and marker, the verdict label, the fix label off; a protected label turns a close into the label", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: ["agent-fix"], timeline: [labeled("agent-fix", "owner")] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "duplicate", duplicate_of: "acme/api#3", text: "Same crash as the earlier report." })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/comments", "POST /repos/acme/api/issues/7/labels", "DELETE /repos/acme/api/issues/7/labels/agent-fix"]);
  expect(firstBody(g)).toMatch(/^Duplicate of acme\/api#3\n\nSame crash as the earlier report\.\n\n<!-- aidenhq:maintainer:duplicate -->/);
  // Asked without its citation, it is refused before anything is sent.
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "duplicate", text: "Same." })).toMatchObject({ kind: "refused", why: expect.stringContaining("duplicate_of") });

  g = await pool("wea158f", { app: mint() });
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api", actions: { duplicate: "close", invalid: "close", fixed: "close" } }] });
  serveVerdict(g, { labels: ["wip"] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "invalid", reason: "the path it names does not exist", text: "Checked at the head." })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/comments", "POST /repos/acme/api/issues/7/labels"]);
  serveVerdict(g, { labels: [] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "fixed", pr: "acme/api#40", merge_sha: "a".repeat(40), text: "The merged change covers it." })).toMatchObject({ kind: "ok" });
  expect(posted(g).slice(2)).toEqual(["POST /repos/acme/api/issues/7/comments", "PATCH /repos/acme/api/issues/7"]);
});

test("a decision verdict needs its authority; it puts needs-decision on and the fix label off", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: ["agent-fix"], timeline: [labeled("agent-fix", "owner")] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "decision", text: "Pick one." })).toMatchObject({ kind: "refused", why: expect.stringContaining("authority") });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "decision", text: "Two options.", authority: "money", evidence: "The fix needs a paid plan." })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/comments", "POST /repos/acme/api/issues/7/labels", "DELETE /repos/acme/api/issues/7/labels/agent-fix"]);
});

const decide = (g: GithubWorld, extra: Record<string, unknown> = {}) => g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "decision", text: "Two options.", authority: "user_visible", evidence: "It changes what the Tasks view lists.", ...extra });

test("a user_visible escalation on the install's own repo needs the recorded owner decision it reverses", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: [] });
  // No citation: refused with what to do instead; nothing is sent.
  expect(await decide(g)).toMatchObject({ kind: "refused", why: expect.stringContaining("builder's call") });
  // A reference that is none of the accepted shapes, and a thread with no member's word, are refused too.
  expect(await decide(g, { decision_ref: "the owner said so last week" })).toMatchObject({ kind: "refused", why: expect.stringContaining("not a citation") });
  const plain = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (path(r) === "/repos/acme/api/issues/3/comments" ? { status: 200, body: [{ author_association: "NONE" }] } : path(r) === "/repos/acme/api/issues/3" ? { status: 200, body: { author_association: "NONE" } } : plain(r, n));
  expect(await decide(g, { decision_ref: "acme/api#3" })).toMatchObject({ kind: "refused", why: expect.stringContaining("no word of a member") });
  expect(await decide(g, { decision_ref: "acme/api#7" })).toMatchObject({ kind: "refused", why: expect.stringContaining("this issue itself") });
  expect(writes(g)).toHaveLength(0);
  // A DECISIONS entry, a memory fact, or a thread where a member decided.
  expect(await decide(g, { decision_ref: "docs/DECISIONS-ours.md O-14" })).toMatchObject({ kind: "ok" });
  const answer = g.vendor.state.answer;
  g.vendor.state.answer = (r, n) => (path(r) === "/repos/acme/api/issues/3/comments" ? { status: 200, body: [{ author_association: "OWNER" }] } : path(r) === "/repos/acme/api/issues/3" ? { status: 200, body: { author_association: "NONE" } } : answer(r, n));
  expect(await decide(g, { decision_ref: "https://github.com/acme/api/issues/3#issuecomment-5" })).toMatchObject({ kind: "ok" });
  expect(posted(g).filter((x) => x.endsWith("/labels"))).toHaveLength(2);
  // Another authority needs no citation.
  expect(await decide(g, { authority: "money", evidence: "The fix needs a paid plan." })).toMatchObject({ kind: "ok" });
});

test("the label tool takes the same gate, and a repo outside the install's own orgs is never the owner's: ask its maintainers on the issue", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: [] });
  const add = (extra: Record<string, unknown> = {}) => g!.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "user_visible", evidence: "It changes what the Tasks view lists.", ...extra });
  expect(await add()).toMatchObject({ kind: "refused", why: expect.stringContaining("builder's call") });
  expect(await add({ decision_ref: "memory: owner decided the All view lists every task" })).toMatchObject({ kind: "ok" });
  g = await pool("wea158f", { app: mint() });
  await g.setting("maintainer_repos", { repos: ["acme/api"] });
  await g.setting("github_fleet_org", "someone-else");
  serveVerdict(g, { labels: [] });
  for (const out of [await decide(g, { decision_ref: "docs/DECISIONS-ours.md O-14" }), await decide(g, { authority: "money", evidence: "The fix needs a paid plan." })]) {
    expect(out).toMatchObject({ kind: "refused", why: expect.stringContaining("CODEOWNERS") });
  }
  expect(writes(g)).toHaveLength(0);
});

test("the gate runs without a signed-in GitHub user: the fleet org still names the install's own repo", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  // An App that covers the repo has no user: `/user` answers the installation's 403, and the gate must not depend on it.
  serveVerdict(g, { labels: [], user: { status: 403, body: { message: "Resource not accessible by integration" } } });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "money", evidence: "The fix needs a paid plan." })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/labels"]);
});

test("a question the owner already answered on the issue is not asked again: the refusal links the answer", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: [], timeline: [labeled("needs-decision", APP.login), { ...labeled("needs-decision", "owner"), event: "unlabeled", created_at: "2026-12-09T10:00:00Z" }], comments: [{ user: { login: "owner" }, created_at: "2026-12-09T09:55:00Z", html_url: "https://github.com/acme/api/issues/7#issuecomment-99" }] });
  expect(await decide(g, { decision_ref: "docs/DECISIONS-ours.md O-14" })).toMatchObject({ kind: "refused", why: expect.stringContaining("https://github.com/acme/api/issues/7#issuecomment-99") });
  expect(writes(g)).toHaveLength(0);
});

test("a no-reply close goes only where the Maintainer's own request is the last word, old enough, and needs-decision never touched the issue", async () => {
  g = await pool("wea158f", { app: mint() });
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api", no_reply_days: 3 }] });
  const ask = { user: { login: APP.login }, body: "Which version?\n\n<!-- aidenhq:maintainer:ask -->", created_at: OLD };
  // A stranger can write the marker, but it is not the install's own account.
  serveVerdict(g, { comments: [{ ...ask, user: { login: "stranger" } }] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "refused", why: expect.stringContaining("request for details") });
  // An issue that ever carried needs-decision, whoever put it there and even after it came off, is never swept.
  serveVerdict(g, { comments: [ask], timeline: [labeled("needs-decision", "stranger"), { ...labeled("needs-decision", "stranger"), event: "unlabeled" }] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "refused", why: expect.stringContaining("needs-decision") });
  // A history too long to read to its end never closes.
  serveVerdict(g, { comments: [ask], longTimeline: true });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "refused", why: expect.stringContaining("timeline is longer") });
  // A request newer than the setting's days waits (said as not yet, so it is asked again later).
  serveVerdict(g, { comments: [{ ...ask, created_at: new Date().toISOString() }], updated: new Date().toISOString() });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "refused", why: expect.stringContaining("not yet:") });
  // An open PR from the repo that names the issue as its fix (closing it, or a bundle's Refs) holds the close.
  serveVerdict(g, { comments: [ask], pulls: [{ number: 50, body: "Refs acme/api#7", head: { repo: { full_name: "acme/api" } } }] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "refused", why: expect.stringContaining("open fixing pull request") });
  expect(writes(g)).toEqual([]);
  serveVerdict(g, { comments: [ask] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "no_reply" })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/comments", "PATCH /repos/acme/api/issues/7"]);
  expect(firstBody(g)).toMatch(/^Not fixing: no reply to the request for details after 3 days; reopen with them\./);
});

test("a timeline too long to read answers unreadable instead of failing the read", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { longTimeline: true });
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [], unreadable: expect.stringContaining("longer than") } });
});

test("a merged bundle fix cites the merge and takes the fix label off the issue it leaves open", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: ["agent-fix", "needs-decision"], timeline: [labeled("agent-fix", "owner")] });
  expect(await g.call("github_issue_verdict", { repo: "acme/api", number: 7, verdict: "merged", pr: "acme/api#50", merge_sha: "b".repeat(40) })).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/issues/7/comments", "DELETE /repos/acme/api/issues/7/labels/agent-fix"]);
  expect(firstBody(g)).toMatch(/^Fixed by acme\/api#50 \(merge b{40}\)/);
});

test("an open issue is fleet-filed only when it is a product-bug report this install's account opened and whose Origin names this install", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const report = (instance: string) => `It broke.\n\nOrigin: instance=${instance} agent=ba9876543210\n\nproduct-bug:runner-rebase\n\n— Mia, AidenHQ agent`;
  const listed = (number: number, body: string, login = APP.login) => ({ ...issue({ labels: [] }), number, body, user: { login }, author_association: "NONE", created_at: "2026-12-01T00:00:00Z" });
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues" ? { status: 200, body: [listed(1, report("0123456789ab")), listed(2, report("fedcba987654")), listed(3, "No marker here.\n\nOrigin: instance=0123456789ab agent=ba9876543210"), listed(4, report("0123456789ab"), "stranger")] } : path(r) === "/user" ? { status: 200, body: { login: "owner" } } : { status: 200, body: {} });
  const Listed = z.object({ kind: z.literal("ok"), result: z.object({ issues: z.array(z.object({ number: z.number(), fleet_filed: z.boolean() })) }) });
  const read = async () => Listed.parse(await g!.call("github_maintained_issues", { repo: "acme/api" })).result.issues.map((i) => [i.number, i.fleet_filed]);
  // Before this install has filed a report it knows no instance id of its own: nothing is its report.
  expect(await read()).toEqual([[1, false], [2, false], [3, false], [4, false]]);
  await g.h.db.owner.pool.query("insert into mod_github.origin (salt, instance) values ('s', 'instance=0123456789ab')");
  // Another install's report (2), text that only names the instance without the report's marker (3), and a copy of this
  // install's report opened by a stranger (4) never count.
  expect(await read()).toEqual([[1, true], [2, false], [3, false], [4, false]]);
});

test("a cited thread's member word is found past the first 100 comments and in a submitted review of a pull request", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: [] });
  const plain = g.vendor.state.answer;
  const hundred = (assoc: string) => Array.from({ length: 100 }, () => ({ author_association: assoc }));
  g.vendor.state.answer = (r, n) => {
    const p = path(r);
    const page = new URLSearchParams(r.path.split("?")[1] ?? "").get("page");
    if (p === "/repos/acme/api/issues/3") return { status: 200, body: { author_association: "NONE" } };
    if (p === "/repos/acme/api/issues/3/comments") return { status: 200, body: page === "2" ? [{ author_association: "MEMBER" }] : hundred("NONE") };
    if (p === "/repos/acme/api/issues/4") return { status: 200, body: { author_association: "NONE", pull_request: {} } };
    if (p === "/repos/acme/api/issues/4/comments") return { status: 200, body: [{ author_association: "NONE" }] };
    if (p === "/repos/acme/api/pulls/4/reviews") return { status: 200, body: [{ author_association: "MEMBER", state: "PENDING" }, { author_association: "OWNER", state: "APPROVED" }] };
    if (p === "/repos/acme/api/issues/5") return { status: 200, body: { author_association: "NONE", pull_request: {} } };
    if (p === "/repos/acme/api/issues/5/comments") return { status: 200, body: [] };
    if (p === "/repos/acme/api/pulls/5/reviews") return { status: 200, body: [{ author_association: "MEMBER", state: "PENDING" }] };
    return plain(r, n);
  };
  expect(await decide(g, { decision_ref: "acme/api#3" })).toMatchObject({ kind: "ok" });
  expect(await decide(g, { decision_ref: "acme/api#4" })).toMatchObject({ kind: "ok" });
  expect(await decide(g, { decision_ref: "acme/api#5" })).toMatchObject({ kind: "refused", why: expect.stringContaining("no word of a member") });
});

test("a review is rechecked right before it is sent: a pull request retargeted or moved after preparation gets nothing posted", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  const OLD = "a".repeat(40);
  // The first read (preparation) matches; every later one (the send-time recheck) says the PR has moved on.
  const serveReview = (after: { head: string; base: string }) => {
    let reads = 0;
    g!.vendor.state.answer = (r) => {
      const p = path(r);
      if (p === "/repos/acme/api/pulls/7" && r.method === "GET") return { status: 200, body: { state: "open", ...(++reads === 1 ? { head: { sha: OLD }, base: { ref: "main" } } : { head: { sha: after.head }, base: { ref: after.base } }) } };
      if (p === "/repos/acme/api/pulls/7/reviews" && r.method === "POST") return { status: 200, body: { id: 1 } };
      return { status: 200, body: {} };
    };
  };
  const review = () => g!.call("github_pr_review", { repo: "acme/api", number: 7, event: "comment", body: "Looks fine.", commit_id: OLD, base: "main" });
  serveReview({ head: "b".repeat(40), base: "main" });
  expect(await review()).not.toMatchObject({ kind: "ok" });
  serveReview({ head: OLD, base: "release" });
  expect(await review()).not.toMatchObject({ kind: "ok" });
  expect(writes(g)).toEqual([]);
  serveReview({ head: OLD, base: "main" });
  expect(await review()).toMatchObject({ kind: "ok" });
  expect(posted(g)).toEqual(["POST /repos/acme/api/pulls/7/reviews"]);
});

test("a large_impact escalation needs only its evidence, no recorded decision", async () => {
  g = await pool("wea158f", { app: mint() });
  await maintained();
  serveVerdict(g, { labels: [] });
  const big = { authority: "large_impact", evidence: "The fix switches the default model of every agent." };
  expect(await decide(g, big)).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", ...big })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "large_impact" })).toMatchObject({ kind: "refused", why: expect.stringContaining("one sentence of evidence") });
  expect(await decide(g, { authority: "large_impact", evidence: undefined })).toMatchObject({ kind: "refused" });
});
