import { expect, test } from "bun:test";
import { noteProblem } from "../../modules/github/src/maintainer.ts";
import { securityPrsFrom, securityPrsKnown } from "../../src/code/index.ts";
import { checkOwnerCall, type OwnerCall } from "../../src/work/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../github-world.ts";

// The Maintainer's github tools through the real github worker against a fake GitHub: trust is a collaborator's role, never
// the issue's text; every write goes only to a listed repo, and a refusal sends nothing. Synthetic data only.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const SIGNATURE = "Sent by assistant from [AidenHQ](https://aidenhq.ai)";
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const writes = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

const ROLES: Record<string, string | undefined> = { owen: "admin", maya: "maintain", mallory: undefined, wanda: "write" };
const labelled = (labels: { event: string; label: { name: string }; actor: { login: string }; created_at: string }[]) => (r: Seen) => {
  const p = path(r);
  const perm = /^\/repos\/acme\/api\/collaborators\/([^/]+)\/permission$/.exec(p)?.[1];
  if (perm) return ROLES[perm] ? { status: 200, body: { role_name: ROLES[perm] } } : { status: 404 };
  if (p === "/repos/acme/api/issues/7/timeline") return { status: 200, body: labels };
  if (p === "/repos/acme/api/issues/7") return { status: 200, body: { number: 7, title: "Crash", html_url: "u", updated_at: "2026-12-01T00:00:00Z", state: "open", labels: labels.map((l) => ({ name: l.label.name })) } };
  if (p === "/repos/acme/api/issues/7/comments" || p === "/repos/acme/api/issues/7/labels") return { status: 201, body: { id: 1 } };
  return { status: 200, body: {} };
};
const event = (login: string, name = "agent-fix", at = "2026-12-01T10:00:00Z") => ({ event: "labeled", label: { name }, actor: { login }, created_at: at });

test("an issue's label is trusted only from a collaborator holding one of the repo's trusted roles", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api", trusted: ["admin", "maintain"] }] });
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/7/timeline" ? { status: 200, body: [event("owen"), event("mallory", "agent-fix", "2026-12-01T11:00:00Z")] } : labelled([])(r));
  const r = await g.call("github_label_events", { repo: "acme/api", number: 7, label: "agent-fix" });
  expect(r).toMatchObject({ kind: "ok", result: { events: [{ actor: "owen", trusted: true }, { actor: "mallory", trusted: false }] } });
  // A write-role collaborator is not trusted unless the entry names write; a bot never is.
  g.vendor.state.answer = (r2) => (path(r2) === "/repos/acme/api/issues/7/timeline" ? { status: 200, body: [event("wanda"), { ...event("aidenhq[bot]"), performed_via_github_app: { id: 9, slug: "aidenhq" } }] } : labelled([])(r2));
  expect(await g.call("github_label_events", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { events: [{ actor: "wanda", trusted: false }, { trusted: false }] } });
});

test("a Maintainer tool refuses a repo nobody listed and sends nothing", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  expect(await g.call("github_label_events", { repo: "acme/other", number: 7 })).toMatchObject({ kind: "failed", error: expect.stringContaining("not a maintained repo") });
  expect(await g.call("github_issue_label", { repo: "acme/other", number: 7, action: "add", label: "needs-decision" })).toMatchObject({ kind: "refused" });
  expect(g.vendor.seen).toHaveLength(0);
});

test("labels change only the Maintainer's own labels, and never on an issue whose fix label an outsider added", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  await g.setting("github_fleet_org", "acme");
  g.vendor.state.answer = labelled([event("owen")]);
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "agent-build" })).toMatchObject({ kind: "refused", why: expect.stringContaining("owner's label") });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "wontfix" })).toMatchObject({ kind: "refused", why: expect.stringContaining("only the") });
  // needs-decision is the owner's authority alone: without a typed authority and its evidence the fleet decides with the fix label.
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "Needs-Decision" })).toMatchObject({ kind: "refused", why: expect.stringContaining("add agent-fix") });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "money" })).toMatchObject({ kind: "refused" });
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "needs-decision", authority: "engineering", evidence: "A design choice between two options." })).toMatchObject({ kind: "refused", why: expect.stringContaining("authority") });
  expect(writes(g)).toHaveLength(0);
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "Needs-Decision", authority: "user_visible", evidence: "The fix adds a banner every user sees.", decision_ref: "docs/DECISIONS-ours.md O-14" })).toMatchObject({ kind: "ok" });
  const [add] = writes(g);
  expect(path(add!)).toBe("/repos/acme/api/issues/7/labels");
  expect(json(add)).toEqual({ labels: ["needs-decision"] });
  // Delivered, it says once which authority is at stake, for the Maintainer's subscriber to ask the owner.
  const asked = (await g.h.q("select body from events.log where workspace_id = $1 and kind = 'github.decision_asked'", [g.h.ws])).map((e) => e.body);
  expect(asked).toEqual([expect.objectContaining({ resource: "acme/api", data: { number: 7, authority: "user_visible", evidence: "The fix adds a banner every user sees.", decision_ref: "docs/DECISIONS-ours.md O-14" } })]);
  g.vendor.state.answer = labelled([event("mallory")]);
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "duplicate" })).toMatchObject({ kind: "refused", why: expect.stringContaining("untrusted") });
  expect(writes(g)).toHaveLength(1);
});

test("the owner-only agent-build action reaches owner routing while the worker still refuses agents", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  g.vendor.state.answer = labelled([event("owen")]);
  // The manifest's declaration is persisted on the tool the worker serves.
  expect((await g.h.q("select owner_actions from core.tools where connection = 'github' and tool = 'github_issue_label'"))[0].owner_actions).toEqual(["agent-build"]);
  // The module still refuses the owner's label to every agent, and sends nothing.
  expect(await g.call("github_issue_label", { repo: "acme/api", number: 7, action: "add", label: "agent-build" })).toMatchObject({ kind: "refused", why: expect.stringContaining("owner's label") });
  expect(g.vendor.seen).toHaveLength(0);
  // Owner routing sees the declared action, through either shape of owner call.
  const route = (call: OwnerCall) => g!.h.tx((t) => checkOwnerCall(t.tx, t.ws, call));
  expect(await route({ class: "grant", connection: "github", tool: "github_issue_label" })).toBeUndefined();
  expect(await route({ class: "access", connection: "github", need: "agent-build" })).toBeUndefined();
  // An undeclared action, and a tool with no owner action, keep the existing refusal.
  expect(await route({ class: "access", connection: "github", need: "agent-fix" })).toMatchObject({ kind: "refused", code: "not_owner_only" });
  expect(await route({ class: "grant", connection: "github", tool: "github_issue_comment" })).toMatchObject({ kind: "refused", code: "not_owner_only" });
});

test("a close posts its note signed with the owner's data replaced, then changes the state once", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  g.vendor.state.answer = labelled([event("owen")]);
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed", note: "Fixed by PR #12." })).toMatchObject({ kind: "refused", why: expect.stringContaining("cite the PR") });
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "open", note: "again" })).toMatchObject({ kind: "refused", why: expect.stringContaining("only when closing") });
  expect(writes(g)).toHaveLength(0);
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed", reason: "completed", note: "Fixed by acme/api#12, reported by ann@acme-corp.dev." })).toMatchObject({ kind: "ok" });
  const [note, patch] = writes(g);
  expect(path(note!)).toBe("/repos/acme/api/issues/7/comments");
  expect(String(json(note).body)).toBe(`Fixed by acme/api#12, reported by [redacted].\n\n${SIGNATURE}`);
  expect(json(patch)).toEqual({ state: "closed", state_reason: "completed" });
  // The note goes with no AI review: the instance's paths and hosts come out too, before it is signed.
  expect(await g.call("github_issue_state", { repo: "acme/api", number: 7, state: "closed", reason: "completed", note: "Fixed by acme/api#12; log in /home/ann/app on box1.tail1234.ts.net." })).toMatchObject({ kind: "ok" });
  expect(String(json(writes(g)[2]).body)).toBe(`Fixed by acme/api#12; log in [x] on [x].\n\n${SIGNATURE}`);
});

test("a decision comment counts only from a trusted collaborator, after the trusted label, on an unedited issue", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  const comment = (login: string, at: string) => ({ issue_url: "https://api.github.com/repos/acme/api/issues/7", user: { login, type: "User" }, body: "Go ahead with option B.", created_at: at, html_url: "https://github.com/acme/api/issues/7#c", node_id: "IC_1" });
  const answer = (login: string, at: string, edited: string | null = null) => (r: Seen) => {
    const p = path(r);
    if (p === "/repos/acme/api/issues/comments/55") return { status: 200, body: comment(login, at) };
    if (p === "/graphql") return { status: 200, body: { data: { repository: { issue: { lastEditedAt: edited } }, node: { userContentEdits: { totalCount: 0, nodes: [] } } } } };
    return labelled([event("owen", "needs-decision"), { ...event("x"), label: { name: "needs-decision" } }].slice(0, 1))(r);
  };
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/7" ? { status: 200, body: { number: 7, title: "Change X", body: "Please change X.", state: "open", labels: [{ name: "needs-decision" }], html_url: "u", updated_at: "z" } } : answer("maya", "2026-12-02T10:00:00Z")(r));
  expect(await g.call("github_decision_comment", { repo: "acme/api", number: 7, comment: 55 })).toMatchObject({ kind: "ok", result: { trusted: true, author: "maya", issue: "Change X\n\nPlease change X." } });
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/7" ? { status: 200, body: { number: 7, title: "t", state: "open", labels: [{ name: "needs-decision" }], html_url: "u", updated_at: "z" } } : answer("mallory", "2026-12-02T10:00:00Z")(r));
  expect(await g.call("github_decision_comment", { repo: "acme/api", number: 7, comment: 55 })).toMatchObject({ kind: "ok", result: { trusted: false, reason: expect.stringContaining("not a collaborator") } });
  g.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/7" ? { status: 200, body: { number: 7, title: "t", state: "open", labels: [{ name: "needs-decision" }], html_url: "u", updated_at: "z" } } : answer("maya", "2026-12-02T10:00:00Z", "2026-12-03T00:00:00Z")(r));
  expect(await g.call("github_decision_comment", { repo: "acme/api", number: 7, comment: 55 })).toMatchObject({ result: { trusted: false, reason: expect.stringContaining("edited after the comment") } });
});

test("a repo's file and tree read through its listed repo only, at one resolved commit", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }] });
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/commits/HEAD") return { status: 200, body: { sha: "c".repeat(40) } };
    if (p === "/repos/acme/api/contents/src/a.ts") return { status: 200, body: { encoding: "base64", content: Buffer.from("export const a = 1;\n").toString("base64"), sha: "b".repeat(40) } };
    return { status: 404 };
  };
  expect(await g.call("github_repo_file", { repo: "acme/api", path: "src/a.ts" })).toMatchObject({ kind: "ok", result: { ref: "c".repeat(40), text: "export const a = 1;\n" } });
  expect(await g.call("github_repo_file", { repo: "acme/api", path: "../etc/passwd" })).toMatchObject({ kind: "failed", error: expect.stringContaining("segment") });
});

test("a repo list that cannot be read refuses every Maintainer tool, and the save is refused with the reason", async () => {
  g = await pool("bare");
  await expect(g.setting("maintainer_repos", { repos: [{ repo: "acme/api", triage: "sometimes" }] })).rejects.toThrow("triage");
  await expect(g.setting("maintainer_repos", { repos: [{ repo: "acme/api" }, { repo: "ACME/api" }] })).rejects.toThrow("listed twice");
});

test("hand-graduating needs the product repo setting, and only a listed repo", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/distro" }] });
  expect(await g.call("github_release_graduate", { repo: "acme/distro", tag: "v2026.12.01" })).toMatchObject({ kind: "refused", why: expect.stringContaining("no product repo") });
  expect(await g.call("github_release_graduate", { repo: "acme/api", tag: "v2026.12.01" })).toMatchObject({ kind: "refused", why: expect.stringContaining("not a maintained repo") });
  expect(g.vendor.seen).toHaveLength(0);
});

test("hand-graduating finishes the release: the pre-release made full and latest, its issue closed, the product's release published, and a repeat has nothing left", async () => {
  g = await pool("bare");
  await g.setting("maintainer_repos", { repos: [{ repo: "acme/distro" }] });
  await g.setting("github_product_repo", "acme/product");
  const TAG = "v2026.12.01";
  const SHA = "a".repeat(40);
  const KERNEL = "b".repeat(40);
  const RUN = "https://github.com/acme/distro/actions/runs/200";
  const notes = `Notes.\n\nTested: {"ci_run": "https://github.com/acme/distro/actions/runs/100"}\n`;
  let graduated = false;
  const release = (tag: string, id: number, pre: boolean, body: string) => ({ id, tag_name: tag, draft: false, prerelease: pre, body, published_at: "2026-12-01T09:00:00Z", created_at: "2026-12-01T09:00:00Z", html_url: `https://github.com/acme/distro/releases/tag/${tag}` });
  const handBody = `${notes}\ngraduated by hand: ${RUN} failed before the candidate stage\n`;
  g.vendor.state.answer = (r) => {
    const p = path(r);
    const old = release("v2026.11.30", 4, false, "Old.");
    const cand = graduated ? release(TAG, 5, false, handBody) : release(TAG, 5, true, notes);
    if (r.method !== "GET") return { status: 200, body: {} };
    if (p === "/repos/acme/distro/releases") return { status: 200, body: [cand, old] };
    if (p === "/repos/acme/distro/releases/latest") return { status: 200, body: graduated ? cand : old };
    if (p === `/repos/acme/distro/releases/tags/${TAG}`) return { status: 200, body: cand };
    if (p === "/repos/acme/distro/actions/runs/100") return { status: 200, body: { id: 100, path: ".github/workflows/release.yml", head_branch: TAG, head_sha: SHA, status: "completed", conclusion: "success", created_at: "2026-12-01T09:00:00Z", html_url: "https://github.com/acme/distro/actions/runs/100" } };
    if (p === "/repos/acme/distro/actions/runs/100/jobs") return { status: 200, body: { jobs: [{ name: "publish", conclusion: "success" }] } };
    if (p === `/repos/acme/distro/git/ref/tags/${TAG}`) return { status: 200, body: { object: { type: "commit", sha: SHA } } };
    if (p === "/repos/acme/distro/actions/workflows/graduate.yml/runs") return { status: 200, body: { workflow_runs: [{ id: 200, status: "completed", conclusion: "failure", created_at: "2026-12-01T10:00:00Z", html_url: RUN }] } };
    if (p === "/repos/acme/distro/actions/runs/200/jobs") return { status: 200, body: { jobs: [{ name: "reject", conclusion: "success" }] } };
    if (p === "/repos/acme/distro/issues") return { status: 200, body: graduated ? [] : [{ number: 9, title: `Graduation of ${TAG} didn't finish`, body: `Run: ${RUN}`, user: { login: "github-actions[bot]" } }] };
    if (p === "/repos/acme/distro") return { status: 200, body: { default_branch: "main", private: false } };
    if (p === "/repos/acme/product") return { status: 200, body: { default_branch: "main", private: false } };
    if (p === `/repos/acme/product/releases/tags/${TAG}`) return graduated ? { status: 200, body: { id: 70, tag_name: TAG, draft: false, prerelease: false, created_at: "2026-12-01T11:00:00Z", html_url: "u" } } : { status: 404 };
    if (p === `/repos/acme/distro/contents/releases/${TAG}.json`) return { status: 200, body: { content: Buffer.from(JSON.stringify({ kernel: KERNEL, release: TAG })).toString("base64") } };
    if (p === `/repos/acme/product/git/ref/tags/${TAG}`) return { status: 404 };
    return { status: 404 };
  };
  expect(await g.call("github_release_graduate", { repo: "acme/distro", tag: TAG })).toMatchObject({ kind: "ok" });
  const sent = writes(g).map((r) => `${r.method} ${path(r)}`);
  expect(sent).toEqual(["PATCH /repos/acme/distro/releases/5", "POST /repos/acme/distro/issues/9/comments", "PATCH /repos/acme/distro/issues/9", "POST /repos/acme/product/releases"]);
  const [patch, , close, mirror] = writes(g);
  expect(json(patch)).toMatchObject({ prerelease: false, make_latest: "true", body: expect.stringContaining(`graduated by hand: ${RUN}`) });
  expect(json(close)).toEqual({ state: "closed", state_reason: "completed" });
  expect(json(mirror)).toMatchObject({ tag_name: TAG, target_commitish: KERNEL, make_latest: "true" });
  // The same call again, once GitHub shows it graduated and mirrored, sends nothing more.
  graduated = true;
  const before = writes(g).length;
  expect(await g.call("github_release_graduate", { repo: "acme/distro", tag: TAG })).toMatchObject({ kind: "refused", why: expect.stringContaining("already graduated and mirrored") });
  expect(writes(g)).toHaveLength(before);
});

test("the security-PRs gate asks the Maintainer's entries first, the install's list for any other repo", async () => {
  g = await pool("bare");
  const base = (repo: string) => (repo === "acme/elsewhere" ? true : undefined);
  const ask = securityPrsFrom(g.h.host, base);
  await g.setting("maintainer_repos", { repos: [{ repo: "Acme/Api", security_prs: true }, { repo: "acme/web" }, "acme/docs"] });
  expect([await ask("acme/api"), await ask("ACME/WEB"), await ask("acme/docs")]).toEqual([true, false, false]);
  expect([await ask("acme/elsewhere"), await ask("acme/other")]).toEqual([true, undefined]);
});

test("an unreadable Maintainer answer is no for the publish gate, but unknown (a rejection) for the scan's scope", async () => {
  g = await pool("bare");
  const real = g.h.host;
  const broken = Object.create(real, { workers: { value: { invoke: async () => ({ error: "timed out" }) } } });
  expect(await securityPrsFrom(broken, () => true)("acme/api")).toBe(false);
  await expect(securityPrsKnown(broken, () => true)("acme/api")).rejects.toThrow("could not be read");
  expect(await securityPrsKnown(real, () => undefined)("acme/api")).toBeUndefined();
});

test("a close note cites a PR as owner/name#number or its URL: a bare 'PR #12' is refused", () => {
  expect(noteProblem("Fixed by PR #12.", "closed")).toContain("cite the PR");
  expect(noteProblem("Fixed by acme/api#12 and PR #13.", "closed")).toContain("cite the PR");
  expect(noteProblem("Fixed by acme/api#12.", "closed")).toBeUndefined();
  expect(noteProblem("Fixed by https://github.com/acme/api/pull/12.", "closed")).toBeUndefined();
  expect(noteProblem("see PR #12", "open")).toBeUndefined();
});
