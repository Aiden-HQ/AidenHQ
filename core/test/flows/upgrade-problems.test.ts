import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { argsDigest } from "@aidenhq/core-sdk";
import { append, fileDeploySettled, pagedSince, recordNotice } from "../../src/events/index.ts";
import { WriteId } from "../../src/kinds/index.ts";
import { ownerNotice, upgradeProblems } from "../../src/lifecycle/index.ts";
import { world, type World } from "../fixture.ts";
import type { HostWorld } from "../modhost-world.ts";
import { githubWorld, type GithubWorld } from "../github-world.ts";
import { closeSignin, setup, tokenFile } from "../signin-world.ts";
import { until } from "../until.ts";
import { fleetStatus } from "../../src/work/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";

// The kernel's own check after an update: each problem it sees becomes one public-safe `upgrade.problem`, which the github
// module files on the product repo; a problem nobody files reaches the owner once, as a prefilled link. Synthetic data.

const RELEASE = "core-2026.12.9.1";
const PRODUCT = "a".repeat(40);
const MIN = 60_000;
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
}, 30_000);

type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
const opened = (owner: Q) => owner("insert into core_meta.reopened (release, at) values ($1, now() - interval '1 hour')", [RELEASE]);

type Issue = { fingerprint: string; requested?: string; number: number; url?: string; state: string; state_reason?: string | null };
/** An issue-status read that confirms no issue carries the requested fingerprints. */
const noIssues = async (): Promise<ToolResult> => ({ kind: "ok", result: { issues: [] } });
/** An issue-status read that answers with exactly the issues given for the fingerprints asked about. */
const issueLookup =
  (issues: Issue[]) =>
  async (fingerprints: string[]): Promise<ToolResult> => ({
    kind: "ok",
    result: { issues: issues.filter((issue) => fingerprints.includes(issue.requested ?? issue.fingerprint)) },
  });

/** A failed attempt of `agent` on `task`, with its own work item so the attempts' foreign keys hold. */
let attempt = 0;
const failedRun = async (w: World, agent: string, task: string, why: string, outcome?: Record<string, unknown>) => {
  const item = `upgrade-problems:${++attempt}`;
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [w.ws, item, agent, task]);
  await w.q(
    `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, started_at, ended_at, why, outcome)
     values ($1, $2, $3, $4, $2, $5, 'owner', 'failed', 1, now() - interval '10 minutes', now() - interval '10 minutes', $6, $7)`,
    [w.ws, item, agent, task, item, why, outcome ? JSON.stringify(outcome) : null],
  );
};

test("a problem is filed once on the repository the release came from; before any release settled the owner gets no link until the lookup can confirm", async () => {
  const g: GithubWorld = await githubWorld();
  close = g.close;
  const h = g.h;
  const posted: unknown[] = [];
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0];
    if (path === "/search/issues") return { status: 200, body: { items: [] } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues") return (posted.push(JSON.parse(String(r.body))), { status: 201, body: { number: 9, html_url: "https://github.com/upstream-org/product/issues/9" } });
    return { status: 404, body: {} };
  };
  const owner: Q = async (sql, p = []) => (await h.db.owner.pool.query(sql, p)).rows;
  const refused = (name: string, tier = "official") => owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, $3, 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has')", [h.ws, name, tier]);
  const reserved = (name: string) => owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'official', 'd', 'refused', $3)", [h.ws, name, `${name} is an official module's name, and the local module at /srv/${name} uses it too: official names are reserved, so rename that module`]);
  const outcomes = async (outcome: string) => (await h.q("select 1 from events.log where kind = 'call.outcome' and body->>'outcome' = $1", [outcome])).length;
  const notices = async () => (await h.q("select 1 from events.log where kind = 'notice.owner'")).length;
  await opened(owner);
  let now = new Date();
  const check = upgradeProblems({
    store: h.core.store,
    ws: h.ws,
    owner: ownerNotice(h.core.store, h.ws, "info"),
    repo: () => "upstream-org/product",
    now: () => now,
    issueStatus: (fingerprints, o) => h.host.readOwner({ connection: "github", tool: "github_product_issue_status", args: { fingerprints, upstream: true } }, o),
  });
  // The owner's own product repo is elsewhere: upgrade reports never go there.
  await g.setting("github_product_repo", "owner-org/fork");
  // No release has settled yet, so where it came from is unknown: the status lookup refuses too, and past the wait the
  // owner gets no link until the lookup can confirm the repository.
  await refused("kit");
  await check.run(RELEASE, PRODUCT);
  await until("the refused call's outcome", async () => (await outcomes("refused")) === 1 || undefined, 20_000);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await notices()).toBe(0);
  const waiting = (await h.q("select told, filed from core.upgrade_problems where scope = $1 and fingerprint = $2", [RELEASE, "product-bug:upgrade-module-kit"]))[0];
  expect(waiting).toEqual({ told: false, filed: false });
  // Once a release from upstream-org/product settles, the next official problem is filed there, on the same subscription; the
  // local module beside it, and the official name a local folder claims, are told by module-compat.ts, never filed.
  await fileDeploySettled(h.core.store, h.ws, { release: RELEASE, product: PRODUCT, previous: null, at: new Date(), repo: "upstream-org/product" });
  await refused("kit2");
  await refused("acme-ledger", "local");
  await reserved("probe");
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  await until("the issue is posted", async () => posted.length === 1 || undefined, 20_000);
  expect(posted[0]).toMatchObject({ title: "Upgrade: the kit2 module is refused at load" });
  // The tool's scrub keeps what the report is for: the fingerprint, the release and the official modules on.
  for (const part of ["product-bug:upgrade-module-kit2", RELEASE, "**Modules on:**", "github@"]) expect(JSON.stringify(posted[0])).toContain(part);
  await until("the delivered outcome", async () => (await outcomes("delivered")) === 1 || undefined, 20_000);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(posted.length).toBe(1);
  expect(await h.q("select told from core.upgrade_problems where fingerprint = $1", ["product-bug:upgrade-module-kit2"])).toEqual([{ told: true }]);
  const recorded = (await h.q("select body->>'fingerprint' as f from events.log where kind = 'upgrade.problem' order by 1")).map((r) => r.f);
  expect(recorded).toEqual(["product-bug:upgrade-module-kit", "product-bug:upgrade-module-kit2"]);
  const info = await h.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info'");
  expect(info).toHaveLength(1);
  expect(JSON.stringify(info)).not.toContain("acme-ledger");
  expect(JSON.stringify(info)).not.toContain("probe");
}, 90_000);

// A lost POST answer that GitHub did accept: the signed report is on the resulting issue, so the status hook proves the
// write delivered instead of leaving the work event refused.
test("a lost product-issue POST is proved delivered when the signed report is on the resulting issue", async () => {
  const g = await githubWorld();
  close = g.close;
  const h = g.h;
  await deployed(g);
  const fingerprint = "product-bug:upgrade-lost-new-issue";
  let created: { number: number; html_url: string; state: string; body: string } | undefined;
  let indexed = false;
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0] ?? "";
    if (path === "/search/issues") return { status: 200, body: { items: indexed && created ? [created] : [] } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues") {
      const body = JSON.parse(String(r.body)) as { body?: string };
      created = { number: 9, html_url: "https://github.com/upstream-org/product/issues/9", state: "open", body: String(body.body ?? "") };
      indexed = true;
      return { drop: true };
    }
    if (path === "/repos/upstream-org/product/issues/9") return created ? { status: 200, body: created } : { status: 404, body: {} };
    if (path === "/repos/upstream-org/product/issues/9/comments") return { status: 200, body: [] };
    return { status: 404, body: {} };
  };
  await recordProblem(g, fingerprint, "Upgrade: lost issue report", `upgrade.problem:test:${fingerprint}`);
  const writes = await until(
    "the proved issue write",
    async () => {
      const rows = await h.q("select state, outcome from core.writes where tool = 'github_product_issue'");
      return rows.length === 1 && rows[0]?.state === "delivered" ? rows : undefined;
    },
    20_000,
  );
  expect(writes[0]?.outcome).toMatchObject({ deduplicated: false, number: 9, url: "https://github.com/upstream-org/product/issues/9", state: "open" });
  await until("the delivered call outcome", async () => ((await h.q("select 1 from events.log where kind = 'call.outcome' and body->>'tool' = 'github_product_issue' and body->>'outcome' = 'delivered'")).length ? true : undefined), 20_000);
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
}, 90_000);

// A later identical report has its own per-write mark, so an earlier comment under the same fingerprint cannot prove it landed.
test("an earlier identical report does not prove a later product-issue write delivered", async () => {
  const g = await githubWorld();
  close = g.close;
  const h = g.h;
  await deployed(g);
  const fingerprint = "product-bug:upgrade-identical-reports";
  const existing = { number: 41, html_url: "https://github.com/upstream-org/product/issues/41", state: "open", body: `Earlier issue.\n\n${fingerprint}` };
  const comments: string[] = [];
  let commentPosts = 0;
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0] ?? "";
    if (path === "/search/issues") return { status: 200, body: { items: [existing] } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues/41/comments") {
      commentPosts++;
      const body = JSON.parse(String(r.body)) as { body?: string };
      if (commentPosts === 1) {
        comments.push(String(body.body ?? ""));
        return { status: 201, body: { id: 1, html_url: `${existing.html_url}#issuecomment-1` } };
      }
      return { drop: true };
    }
    if (path === "/repos/upstream-org/product/issues/41") return { status: 200, body: existing };
    if (path === "/repos/upstream-org/product/issues/41/comments") return { status: 200, body: comments.map((body, i) => ({ id: i + 1, body })) };
    return { status: 404, body: {} };
  };
  await recordProblem(g, fingerprint, "Upgrade: identical report", "upgrade.problem:test:identical-a");
  await until("the first report to land", async () => {
    const rows = await h.q("select state from core.writes where tool = 'github_product_issue'");
    return rows.length === 1 && rows[0]?.state === "delivered" && comments.length === 1 ? true : undefined;
  }, 20_000);
  // The same text is reported again: its comment POST never lands, and only the earlier comment is on GitHub.
  await recordProblem(g, fingerprint, "Upgrade: identical report", "upgrade.problem:test:identical-b");
  const writes = await until(
    "the second write to settle",
    async () => {
      const rows = await h.q("select state from core.writes where tool = 'github_product_issue' order by created_at");
      return rows.length === 2 && (rows[1]?.state === "unknown" || rows[1]?.state === "delivered") ? rows : undefined;
    },
    30_000,
  );
  expect(writes.map((r) => r.state)).toEqual(["delivered", "unknown"]);
  expect(commentPosts).toBe(2);
  expect(comments).toHaveLength(1);
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
}, 90_000);

// A completed issue's report posts a comment and then reopens it: if GitHub refuses the reopen and the comment is not
// yet visible to proof, the upgrade retry keeps the same operation and recovers only the missing reopen.
test("an upgrade retry after a partial product-issue delivery does not duplicate the comment", async () => {
  const g = await githubWorld();
  close = g.close;
  const h = g.h;
  await deployed(g);
  const fingerprint = "product-bug:upgrade-reopen-refused";
  const issue = { number: 41, html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: `Earlier report.\n\n${fingerprint}` };
  const comments: string[] = [];
  let commentsVisible = false;
  let patches = 0;
  let applied = 0;
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0] ?? "";
    if (path === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (path === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues/41/comments") {
      const body = JSON.parse(String(r.body)) as { body?: string };
      comments.push(String(body.body ?? ""));
      return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    }
    if (r.method === "PATCH" && path === "/repos/upstream-org/product/issues/41") {
      patches++;
      if (patches === 1) return { status: 422, body: { message: "Validation Failed" } };
      expect(JSON.parse(String(r.body))).toEqual({ status: "Backlog" });
      issue.state = "open";
      issue.state_reason = "reopened";
      applied++;
      return { status: 200, body: issue };
    }
    if (path === "/repos/upstream-org/product/issues/41") return { status: 200, body: issue };
    if (path === "/repos/upstream-org/product/issues/41/comments") return { status: 200, body: commentsVisible ? comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) : [] };
    return { status: 404, body: {} };
  };
  await recordProblem(g, fingerprint, "Upgrade: reopen refused", `upgrade.problem:test:${fingerprint}`);
  await until(
    "the partial delivery to stay unknown",
    async () => {
      const rows = await h.q("select state from core.writes where tool = 'github_product_issue'");
      return patches === 1 && rows.length === 1 && rows[0]?.state === "unknown" ? true : undefined;
    },
    20_000,
  );
  await until("the problem to be owed again", async () => {
    const rows = (await h.db.owner.pool.query('select sent from "mod_github".upgrade_problems where fingerprint = $1', [fingerprint])).rows;
    return rows[0] && rows[0].sent === null ? true : undefined;
  }, 20_000);
  expect(comments).toHaveLength(1);
  expect(patches).toBe(1);
  expect(issue.state).toBe("closed");
  // The retry sees the signed comment and resumes only the approved reopen; the comment is never posted again.
  commentsVisible = true;
  const slot = new Date().toISOString();
  await h.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: `tick:reopen:${slot}`, kind: "github.tick", actor: { kind: "system" }, body: { name: "churn", slot } }));
  const writes = await until(
    "the retry to prove the same write delivered",
    async () => {
      const rows = await h.q("select state, outcome from core.writes where tool = 'github_product_issue' order by created_at");
      return rows.length === 1 && rows[0]?.state === "delivered" ? rows : undefined;
    },
    30_000,
  );
  expect(writes[0]?.outcome).toMatchObject({ deduplicated: true, number: 41, state: "open", reopened: true, url: issue.html_url });
  expect(comments).toHaveLength(1);
  expect(patches).toBe(2);
  expect(applied).toBe(1);
  expect(issue.state).toBe("open");
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
}, 90_000);

async function deployed(g: GithubWorld): Promise<void> {
  const r = await g.h.host.workers.invoke(
    "github",
    "subscriber:github.on_deploy",
    { events: [{ position: "deploy:test", kind: "deploy.settled", body: { release: RELEASE, product: PRODUCT, repo: "upstream-org/product", previous: null, at: new Date().toISOString() } }] },
    20_000,
    {},
  );
  if (!("ok" in r)) throw new Error(`on_deploy: ${r.why}`);
}

async function recordProblem(g: GithubWorld, fingerprint: string, title: string, sourceId: string): Promise<void> {
  const body = { fingerprint, module: "x", title, text: `${title}.`, reproduction: "1. run", log: "boom", product: PRODUCT };
  await g.h.core.store.tx((tx) => append(tx, g.h.ws, { source: "core", sourceId, kind: "upgrade.problem", actor: { kind: "system" }, body }));
}

const refusedDispositions = async (h: HostWorld): Promise<unknown[]> => h.q("select why from core.dispositions where outcome = 'refused'");
const deadEvents = async (h: HostWorld): Promise<unknown[]> => (await h.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).dead_events.items;

test("a resumed product-issue reopen is reauthorized before sending", async () => {
  const g = await githubWorld();
  close = g.close;
  const h = g.h;
  await deployed(g);
  const fingerprint = "product-bug:upgrade-resume-auth";
  const issue = { number: 41, html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: `Earlier report.\n\n${fingerprint}` };
  const comments: string[] = [];
  let commentsVisible = false;
  let patches = 0;
  let applied = 0;
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0] ?? "";
    if (path === "/search/issues") return { status: 200, body: { items: [issue] } };
    if (path === "/graphql") return { status: 200, body: { data: { repository: { issue: { viewerCanSetStatus: true } } } } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues/41/comments") {
      const body = JSON.parse(String(r.body)) as { body?: string };
      comments.push(String(body.body ?? ""));
      return { status: 201, body: { id: 1, html_url: `${issue.html_url}#issuecomment-1` } };
    }
    if (r.method === "PATCH" && path === "/repos/upstream-org/product/issues/41") {
      patches++;
      if (patches === 1) return { status: 422, body: { message: "Validation Failed" } };
      issue.state = "open";
      issue.state_reason = "reopened";
      applied++;
      return { status: 200, body: issue };
    }
    if (path === "/repos/upstream-org/product/issues/41") return { status: 200, body: issue };
    if (path === "/repos/upstream-org/product/issues/41/comments") return { status: 200, body: commentsVisible ? comments.map((body, i) => ({ id: i + 1, body, created_at: "2026-12-16T19:00:00Z" })) : [] };
    return { status: 404, body: {} };
  };
  await recordProblem(g, fingerprint, "Upgrade: resume auth", `upgrade.problem:test:${fingerprint}`);
  await until("the partial delivery to stay unknown", async () => {
    const rows = await h.q("select id, state from core.writes where tool = 'github_product_issue'");
    return patches === 1 && rows.length === 1 && rows[0]?.state === "unknown" ? rows : undefined;
  }, 20_000);
  const id = WriteId.parse(String((await h.q("select id from core.writes where tool = 'github_product_issue'"))[0]?.id));
  const grant = (await h.db.owner.pool.query("select g.workspace_id, g.agent_id, g.connection, g.tool from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where a.key = 'flow-churn' and g.connection = 'github' and g.tool = 'github_product_issue'")).rows[0];
  expect(grant).toBeDefined();
  commentsVisible = true;
  await h.db.owner.pool.query("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4", [grant!.workspace_id, grant!.agent_id, grant!.connection, grant!.tool]);
  expect(await h.core.writes.proveUnknown(h.ws, id)).toBe("unknown");
  expect(patches).toBe(1);
  expect(issue.state).toBe("closed");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4)", [grant!.workspace_id, grant!.agent_id, grant!.connection, grant!.tool]);
  expect(await h.core.writes.proveUnknown(h.ws, id)).toBe("delivered");
  expect(patches).toBe(2);
  expect(applied).toBe(1);
  expect(issue.state).toBe("open");
}, 90_000);

test("retry-pending upgrade problems stay out of the owner fallback and terminal failures name their cause", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, params = []) => (await w.db.owner.pool.query(sql, params)).rows;
  const refused = (name: string) => owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has')", [w.ws, name]);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded')", [w.ws]);
  await owner("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected')", [w.ws]);
  await opened(owner);
  for (const name of ["kit-limit", "kit-unknown", "kit-terminal", "kit-quiet"]) await refused(name);
  let now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "AidenHQ/AidenHQ", now: () => now, issueStatus: noIssues });
  await check.run(RELEASE, PRODUCT);
  const queued = await owner("select position from core.upgrade_problems where workspace_id = $1 and scope = $2 and fingerprint = any($3::text[])", [w.ws, RELEASE, ["product-bug:upgrade-module-kit-limit", "product-bug:upgrade-module-kit-unknown"]]);
  for (const row of queued) await w.core.store.tx((tx) => append(tx, w.ws, { source: "github", sourceId: `sub:test:${String(row.position)}:0`, kind: "github.due", actor: { kind: "system" }, body: {} }));
  const outcome = (name: string, body: Record<string, unknown>) =>
    w.core.store.tx((tx) => append(tx, w.ws, { source: "github", sourceId: `outcome:${name}`, kind: "call.outcome", actor: { kind: "system" }, body: { position: "9999", ref: `product-bug:upgrade-module-${name}`, connection: "github", tool: "github_product_issue", ...body } }));
  await outcome("kit-limit", { outcome: "refused", code: "spend_limit", why: "the install's spend limit is reached" });
  await outcome("kit-unknown", { outcome: "unknown" });
  await outcome("kit-terminal", { outcome: "failed", why: "no release has settled on this install yet, so the repository it came from is not known: nothing is filed" });
  await owner("update core.upgrade_problems set at = now() - interval '8 days' where workspace_id = $1 and fingerprint in ($2, $3)", [w.ws, "product-bug:upgrade-module-kit-limit", "product-bug:upgrade-module-kit-unknown"]);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  const notices = await w.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info'");
  expect(notices).toHaveLength(1);
  const text = decodeURIComponent(String((notices[0]?.body as { text?: string } | undefined)?.text ?? ""));
  expect(text).toContain("Fingerprint: product-bug:upgrade-module-kit-terminal");
  expect(text).toContain("Fingerprint: product-bug:upgrade-module-kit-quiet");
  expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-limit");
  expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-unknown");
  expect(text).toContain("no release has settled on this install yet");
  expect(text).not.toContain("GitHub isn't connected here");
}, 60_000);

test("the owner fallback confirms with GitHub: an existing open or closed issue suppresses the link and marks the problem reported", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, params = []) => (await w.db.owner.pool.query(sql, params)).rows;
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded')", [w.ws]);
  await owner("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected')", [w.ws]);
  await opened(owner);
  for (const name of ["kit-open", "kit-closed", "kit-long", "kit-absent"]) {
    await owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has')", [w.ws, name]);
  }
  let now = new Date();
  const logged: unknown[] = [];
  const wasError = console.error;
  console.error = (...a: unknown[]) => void logged.push(a);
  try {
    const check = upgradeProblems({
      store: w.core.store,
      ws: w.ws,
      owner: ownerNotice(w.core.store, w.ws, "info"),
      repo: () => "AidenHQ/AidenHQ",
      now: () => now,
      issueStatus: issueLookup([
        { fingerprint: "product-bug:upgrade-module-kit-open", number: 4924, state: "open" },
        { fingerprint: "product-bug:upgrade-module-kit-closed", number: 4671, state: "closed", state_reason: "completed" },
        { fingerprint: "product-bug:upgrade-module-kit-long-capped", requested: "product-bug:upgrade-module-kit-long", number: 4925, state: "open" },
      ]),
    });
    await check.run(RELEASE, PRODUCT);
    const outcome = (name: string, body: Record<string, unknown>) =>
      w.core.store.tx((tx) => append(tx, w.ws, { source: "github", sourceId: `outcome:${name}`, kind: "call.outcome", actor: { kind: "system" }, body: { position: "9999", ref: `product-bug:upgrade-module-${name}`, connection: "github", tool: "github_product_issue", ...body } }));
    // The status check runs for terminal outcomes too, not only for a filer that never answered.
    await outcome("kit-open", { outcome: "failed", why: "the product repo is unavailable" });
    await outcome("kit-closed", { outcome: "refused", code: "plan_failed", why: "GitHub plan failed" });
    now = new Date(now.getTime() + 11 * MIN);
    await check.run(RELEASE, PRODUCT);
    const notices = await w.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info'");
    expect(notices).toHaveLength(1);
    const text = decodeURIComponent(String((notices[0]?.body as { text?: string } | undefined)?.text ?? ""));
    expect(text).toContain("Fingerprint: product-bug:upgrade-module-kit-absent");
    expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-open");
    expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-closed");
    expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-long");
    expect(await w.q("select fingerprint, told, filed from core.upgrade_problems where scope = $1 order by fingerprint", [RELEASE])).toEqual([
      { fingerprint: "product-bug:upgrade-module-kit-absent", told: true, filed: false },
      { fingerprint: "product-bug:upgrade-module-kit-closed", told: true, filed: true },
      { fingerprint: "product-bug:upgrade-module-kit-long", told: true, filed: true },
      { fingerprint: "product-bug:upgrade-module-kit-open", told: true, filed: true },
    ]);
    const lines = logged.map((line) => JSON.stringify(line)).join("\n");
    expect(lines).toContain("product-bug:upgrade-module-kit-open");
    expect(lines).toContain("#4924");
    expect(lines).toContain("the product repo is unavailable");
    expect(lines).toContain("product-bug:upgrade-module-kit-closed");
    expect(lines).toContain("#4671");
    expect(lines).toContain("closed (completed)");
    expect(lines).toContain("plan_failed");
    // Marked reported upstream: a later pass offers neither found problem again.
    now = new Date(now.getTime() + 11 * MIN);
    await check.run(RELEASE, PRODUCT);
    expect(await w.q("select 1 from events.log where kind = 'notice.owner' and body->>'kind' = 'info'")).toHaveLength(1);
  } finally {
    console.error = wasError;
  }
}, 60_000);

test("a spend-limit refusal stays retryable without a dead event and delivers after room returns", async () => {
  const g = await githubWorld();
  close = g.close;
  const h = g.h;
  await deployed(g);
  const fingerprint = "product-bug:upgrade-spend-limit";
  let posted = 0;
  g.vendor.state.answer = (r) => {
    const path = r.path.split("?")[0];
    if (path === "/search/issues") return { status: 200, body: { items: [] } };
    if (r.method === "POST" && path === "/repos/upstream-org/product/issues") {
      posted++;
      return { status: 201, body: { number: 9, html_url: "https://github.com/upstream-org/product/issues/9" } };
    }
    return { status: 404, body: {} };
  };
  await g.setting("spend_day_usd", 0.01);
  await h.db.owner.pool.query("insert into core.spend_days (workspace_id, day, usd) values ($1, current_date, 0.02)", [h.ws]);
  expect(await h.core.store.tx((tx) => h.core.billing.reserveKeyed(tx, h.ws, { key: "test:upgrade-spend-limit", component: "test", estimateUsd: 0.02 }))).toMatchObject({ code: "spend_limit" });
  await recordProblem(g, fingerprint, "Upgrade: spend-limit retry", `upgrade.problem:test:${fingerprint}`);
  const outcomes = async () => (await h.q("select body from events.log where kind = 'call.outcome' and body->>'ref' = $1 order by position", [fingerprint])).map((r) => r.body as Record<string, unknown>);
  await until("the spend-limit outcome", async () => (await outcomes()).some((o) => o.outcome === "refused" && o.code === "spend_limit") || undefined, 20_000);
  expect((await outcomes()).find((o) => o.code === "spend_limit")).toMatchObject({
    args_digest: argsDigest({ fingerprint, title: "Upgrade: spend-limit retry", body: "Upgrade: spend-limit retry.", upstream: true, evidence: { module: "x", version: PRODUCT, reproduction: "1. run", log: "boom" } }),
  });
  const row = async () => (await h.db.owner.pool.query('select sent, tries, retry_at <= now() as due from "mod_github".upgrade_problems where fingerprint = $1', [fingerprint])).rows[0];
  await until("the spend-limit outcome to clear the claim", async () => {
    const current = await row();
    return current?.sent === null && current.tries === 1 ? true : undefined;
  }, 20_000);
  expect(await row()).toMatchObject({ sent: null, tries: 1, due: true });
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
  const tick = (slot: string) => h.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: `tick:${slot}:${fingerprint}`, kind: "github.tick", actor: { kind: "system" }, body: { name: "churn", slot } }));
  await tick("retry");
  await until("the second spend-limit outcome", async () => (await outcomes()).filter((o) => o.outcome === "refused" && o.code === "spend_limit").length >= 2 || undefined, 20_000);
  await until("the second spend-limit outcome to back off", async () => {
    const current = await row();
    return current?.sent === null && current.tries === 2 ? true : undefined;
  }, 20_000);
  expect(await row()).toMatchObject({ sent: null, tries: 2, due: false });
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
  await g.setting("spend_day_usd", 1);
  await h.db.owner.pool.query('update "mod_github".upgrade_problems set retry_at = now() where fingerprint = $1', [fingerprint]);
  await tick("room");
  await until("the issue is filed", async () => {
    const rows = await h.q("select state from core.writes where tool = 'github_product_issue'");
    return rows.length === 1 && rows[0]?.state === "delivered" ? true : undefined;
  }, 20_000);
  expect(posted).toBe(1);
  expect(await h.q("select state from core.writes where tool = 'github_product_issue'")).toEqual([{ state: "delivered" }]);
  expect(await refusedDispositions(h)).toEqual([]);
  expect(await deadEvents(h)).toEqual([]);
}, 90_000);

test("with no filer the owner gets each problem once as a link, and nothing public names the install", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  // Owner data the check must never pass on publicly (the install's own board notice may name it): a local module's name and
  // error, a setting's value, an org in a grant's reason.
  const secret = ["acme-ledger", "ada@acme.test", "10.1.2.3", "acme-private", "acme_private"];
  // The chat connection said connected before the release opened (the check's first release: no kept set) and asks for a
  // sign-in after it.
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "chat:x", kind: "connection.status", actor: { kind: "system" }, body: { connection: "chat", module: "chat", status: "connected" } }));
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "extra:x", kind: "connection.status", actor: { kind: "system" }, body: { connection: "extra", module: "chat", status: "connected" } }));
  await owner("update events.log set at = now() - interval '2 hours' where source_id = 'chat:x'");
  await opened(owner);
  await owner(
    `insert into core.modules (workspace_id, name, tier, digest, state, why) values
       ($1, 'kit', 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has: setting kit_url is "https://acme-private.example"'),
       ($1, 'acme-ledger', 'local', 'd', 'refused', 'agent ledger reports to ada@acme.test at 10.1.2.3'),
       ($1, 'probe', 'official', 'd', 'refused', 'probe is an official module''s name, and the third-party module at /srv/acme-private/probe uses it too: official names are reserved, so rename that module'),
       ($1, 'chat', 'official', 'd', 'loaded', null)`,
    [w.ws],
  );

  await owner("insert into core.connections (workspace_id, name, module, transport, status, last_ok_at) values ($1, 'chat', 'chat', '{}', 'needs_connect', now() - interval '2 hours')", [w.ws]);
  // An optional extra that stopped is the fleet's, never the owner's: no page and no upgrade problem for it.
  await owner("update events.log set at = now() - interval '2 hours' where source_id = 'extra:x'");
  await owner("insert into core.connections (workspace_id, name, module, transport, status, last_ok_at, optional) values ($1, 'extra', 'chat', '{}', 'needs_connect', now() - interval '2 hours', true)", [w.ws]);
  let now = new Date();
  // Settings the catalog left out are a problem, never a refusal: an official module's are filed, a local one's only counted.
  const declErrors = () => [{ module: "chat", why: "chat_mode is declared by both acme-ledger and chat", others: ["acme-ledger"] }, { module: "acme-ledger", why: "acme_private_key looks like a secret" }];
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), declErrors, repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  const recorded = async () => (await w.q("select body from events.log where kind = 'upgrade.problem' order by source_id")).map((r) => r.body as { fingerprint: string });
  // The first settled pass only primes a connection problem: it waits for the next pass to confirm it.
  expect((await recorded()).map((p) => p.fingerprint).sort()).toEqual([
    "product-bug:upgrade-module-kit",
    "product-bug:upgrade-settings-chat",
    "product-bug:upgrade-settings-local",
  ]);
  // The local module's refusal, and the official name a third-party folder claims, are the install's own: told by module-compat.ts,
  // never filed and never an owner notice here. The lost chat sign-in is paged at once. Within the wait no
  // link is sent; past it, the notices hold every link, each ending with its fingerprint; then never again.
  const info = "select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info' order by position";
  expect((await w.q("select body->>'subject' as s from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).map((r) => r.s)).toEqual(["connection:chat"]);
  expect(await w.q(info)).toHaveLength(0);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  const problems = await recorded();
  expect(problems.map((p) => p.fingerprint).sort()).toEqual([
    "product-bug:upgrade-connection-chat",
    "product-bug:upgrade-module-kit",
    "product-bug:upgrade-settings-chat",
    "product-bug:upgrade-settings-local",
  ]);
  for (const s of secret) expect(JSON.stringify(problems)).not.toContain(s);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  const notices = await w.q(info);
  const links = notices.filter((n) => String((n.body as { text?: string }).text).includes("issues/new?title="));
  const text = JSON.stringify(links.map((n) => n.body));
  for (const p of problems) expect(text).toContain(encodeURIComponent(`Fingerprint: ${p.fingerprint}`));
  expect(text).toContain("https://github.com/Aiden-HQ/AidenHQ/issues/new?title=");
  for (const s of secret) expect(decodeURIComponent(text)).not.toContain(s);
  // No notice names the local module or its loader text.
  expect(JSON.stringify(notices)).not.toContain("acme-ledger");
  expect(JSON.stringify(notices)).not.toContain("ada@acme.test");
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await w.q(info)).toHaveLength(notices.length);
}, 60_000);

// A live check is evidence, but not every non-ok answer is a break: outages, reconnecting adapters and probe errors skip
// this pass, and a row that heals while the probe runs is no longer broken when the row is re-read.
test("a connection problem is skipped when its live check is an outage, waiting, error, or already healed", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "chat:x", kind: "connection.status", actor: { kind: "system" }, body: { connection: "chat", module: "chat", status: "connected" } }));
  await owner("update events.log set at = now() - interval '2 hours' where source_id = 'chat:x'");
  await opened(owner);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'chat', 'official', 'd', 'loaded')", [w.ws]);
  await owner("insert into core.connections (workspace_id, name, module, transport, status, problem) values ($1, 'chat', 'chat', '{}', 'problem', 'the vendor check failed')", [w.ws]);
  let mode: "outage" | "waiting" | "throw" | "healed" = "outage";
  let calls = 0;
  const live = async (): Promise<{ ok: true } | { ok: false; problem: string; fix: string; outage?: true; waiting?: true }> => {
    calls++;
    if (mode === "throw") throw new Error("vendor check failed");
    if (mode === "healed") {
      await owner("update core.connections set status = 'connected', problem = null where workspace_id = $1 and name = 'chat'", [w.ws]);
      return { ok: false, problem: "the check did not answer", fix: "retry" };
    }
    return mode === "outage"
      ? { ok: false, problem: "vendor down", fix: "retry", outage: true }
      : { ok: false, problem: "adapter reconnecting", fix: "wait", waiting: true };
  };
  let now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now, signinCheck: live });
  for (const next of ["outage", "waiting", "throw"] as const) {
    mode = next;
    await check.run(RELEASE, PRODUCT);
    expect(await w.q("select 1 from core.upgrade_problems")).toHaveLength(0);
    now = new Date(now.getTime() + 11 * MIN);
    await check.run(RELEASE, PRODUCT);
    expect(await w.q("select 1 from core.upgrade_problems")).toHaveLength(0);
    expect(await w.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(0);
    now = new Date(now.getTime() + 11 * MIN);
  }
  await owner("update core.connections set status = 'problem', problem = 'the vendor check failed' where workspace_id = $1 and name = 'chat'", [w.ws]);
  mode = "healed";
  await check.run(RELEASE, PRODUCT);
  expect((await w.q("select status from core.connections where workspace_id = $1 and name = 'chat'", [w.ws]))[0]).toMatchObject({ status: "connected" });
  expect(await w.q("select 1 from core.upgrade_problems")).toHaveLength(0);
  expect(calls).toBe(7);
}, 30_000);

// A live check that still refuses the sign-in is a real break: two consecutive passes record it once and stop there.
test("a connection whose live check still fails is recorded once on the second pass", async () => {
  const g = await githubWorld({ kernelCredentials: true });
  close = g.close;
  const h = g.h;
  await h.host.credentials.put("github", "default", {
    access_token: "token-gh",
    refresh_token: "refresh-gh",
    client_id: "client-test",
    token_endpoint: `${g.vendor.url}/token`,
    expires_at: Date.now() - 1,
  });
  g.vendor.state.answer = (r) => {
    if (r.path === "/user") return { status: 401, body: { message: "Bad credentials" } };
    if (r.path === "/token") return { status: 400, body: { error: "invalid_grant" } };
    return { status: 200, body: {} };
  };
  const owner: Q = async (sql, p = []) => (await h.db.owner.pool.query(sql, p)).rows;
  await owner("update events.log set at = now() - interval '2 hours' where kind = 'connection.status' and body->>'connection' = 'github'");
  await opened(owner);
  await owner("update core.connections set status = 'needs_connect', problem = null where workspace_id = $1 and name = 'github'", [h.ws]);
  let now = new Date();
  const check = upgradeProblems({ store: h.core.store, ws: h.ws, owner: ownerNotice(h.core.store, h.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now, signinCheck: h.host.signin.check });
  await check.run(RELEASE, PRODUCT);
  expect(await h.q("select 1 from core.upgrade_problems")).toHaveLength(0);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect((await h.q("select fingerprint from core.upgrade_problems")).map((r) => r.fingerprint)).toEqual(["product-bug:upgrade-connection-github"]);
  expect(await h.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(1);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await h.q("select 1 from core.upgrade_problems")).toHaveLength(1);
  expect(await h.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(1);
}, 60_000);

// 2026-12-09: Slack, connected under the release before, lost its sign-in half an hour into the next one (its 12-hour token ran
// out and the vendor would not renew it). The token file stayed; only the owner could sign in again. The check pages them once,
// as the sign-in Slack's user connection borrows; a sign-in an agent already paged them about, or one they disconnected
// themselves, is not paged.
test("a sign-in lost after an update pages the owner once, as its lender, unless they were already paged about it", async () => {
  // The signin module's lenders and the connections that borrow their sign-in: chat = sgn-public (user: sgn-borrow), mail = sgn-lend (user: sgn-use), docs = sgn-dyn.
  const s = await setup();
  const w = s.w;
  close = closeSignin;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  const creds = w.host.credentials;
  const vendor = s.v;
  // Each sign-in is connected under the release before; its token has run out and waits for its refresh.
  for (const name of ["sgn-public", "sgn-lend", "sgn-dyn"]) {
    const issued = vendor.seed();
    await creds.put(name, "default", { access_token: issued.access_token, refresh_token: issued.refresh_token, client_id: "client-test", token_endpoint: `${vendor.base}/token`, expires_at: Date.now() - 1 });
  }
  const status = async () => Object.fromEntries((await w.q("select name, status from core.connections where name like 'sgn-%' order by name")).map((r) => [String(r.name), String(r.status)]));
  const connected = { "sgn-borrow": "connected", "sgn-dyn": "connected", "sgn-lend": "connected", "sgn-public": "connected", "sgn-use": "connected" };
  expect(await status()).toMatchObject(connected);
  await owner("insert into core_meta.reopened (release, at) values ($1, now())", [RELEASE]);
  // The new release runs; the vendor refuses to renew: the token file stays, the grant is dead, and both lapse.
  vendor.cfg.revoked = true;
  expect(await creds.get("sgn-public")).toBeUndefined();
  expect(await creds.get("sgn-lend")).toBeUndefined();
  expect(readFileSync(tokenFile(w, "sgn-public", "default"), "utf8")).toBeDefined();
  // The owner disconnects docs themselves: their own word, not the update's loss.
  await creds.remove("sgn-dyn", "default");
  expect(await status()).toMatchObject({ "sgn-borrow": "needs_connect", "sgn-dyn": "needs_connect", "sgn-lend": "needs_connect", "sgn-public": "needs_connect", "sgn-use": "needs_connect" });
  // An agent already paged the owner about mail, and the channel delivered it: one page for the sign-in its user connection borrows.
  await owner(
    "insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values ($1, 'test:lend-page', 'alert', 'Lend needs connecting again.', 'lend-page', 'delivered', 'connection:sgn-use', '{}')",
    [w.ws],
  );
  let now = new Date(Date.now() + 31 * MIN);
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  const alerts = async () => (await w.q("select body from events.log where kind = 'notice.owner' and source = 'core' and body->>'kind' = 'alert'")).map((r) => r.body);
  await check.run(RELEASE, PRODUCT);
  // The owner is paged once, for the sign-in they must redo; the connection problems wait for the next pass to be confirmed.
  expect(await alerts()).toEqual([
    { kind: "alert", subject: "connection:sgn-public", text: `sgn-public stopped working after the update to ${RELEASE}: it was connected before and needs connecting again now. Only you can sign in: Connections → sgn-public → Connect.` },
  ]);
  expect(await w.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(0);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  // Every lost connection is still a problem to file.
  const fingerprints = (await w.q("select body->>'fingerprint' as f from events.log where kind = 'upgrade.problem' order by 1")).map((r) => r.f);
  expect(fingerprints).toEqual(["product-bug:upgrade-connection-sgn-borrow", "product-bug:upgrade-connection-sgn-dyn", "product-bug:upgrade-connection-sgn-lend", "product-bug:upgrade-connection-sgn-public", "product-bug:upgrade-connection-sgn-use"]);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await alerts()).toHaveLength(1);
  // Its channel timed out, so `notify` marked the send unknown and stopped: a later pass records a new alert rather than reusing
  // the lost event's id and leaving the owner unpaged.
  const first = (await w.q("select source, source_id from events.log where kind = 'notice.owner' and source = 'core' and body->>'subject' = 'connection:sgn-public'"))[0];
  const source = `${String(first?.source)}:${String(first?.source_id)}`;
  await until("notify takes the alert in", async () => (await w.q("select 1 from core.notices where source = $1", [source])).length === 1);
  await w.q("update core.notices set state = 'unknown' where workspace_id = $1 and source = $2", [w.ws, source]);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await alerts()).toHaveLength(2);
}, 60_000);

// A page is a notice on its way (recorded and not yet taken in, queued, or delivered). One whose send ended `unknown` may never
// have reached the owner, and `notify` stops trying it, so it must not suppress the reconnect alert.
test("a page on its way or delivered suppresses the next; an unknown one does not", async () => {
  const w = await world();
  close = w.close;
  const at = new Date(Date.now() - MIN);
  const subjects = ["connection:slack"];
  // Recorded, not yet taken in by `notify`: intake is about to queue it, so the next page still waits on it.
  await w.core.store.tx((tx) => recordNotice(tx, w.ws, { source: "test", key: "page", actor: { kind: "system" }, notice: { kind: "alert", text: "Slack needs connecting again.", subject: "connection:slack" } }));
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeInstanceOf(Date);
  // Queued (on its way) and delivered both count.
  await w.q("insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values ($1, 'test:page', 'alert', 'Slack needs connecting again.', 'k', 'queued', 'connection:slack', '{}')", [w.ws]);
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeInstanceOf(Date);
  await w.q("update core.notices set state = 'delivered' where workspace_id = $1 and source = 'test:page'", [w.ws]);
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeInstanceOf(Date);
  // A send whose outcome is unknown may never have arrived, and `notify` stops trying: not a page.
  await w.q("update core.notices set state = 'unknown' where workspace_id = $1 and source = 'test:page'", [w.ws]);
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeUndefined();
  // A notice with one-tap answers asks the owner now whatever its kind says; an ordinary digest line does not.
  await w.q("update core.notices set kind = 'info', questions = '[\"Reconnect\"]', state = 'queued' where workspace_id = $1 and source = 'test:page'", [w.ws]);
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeInstanceOf(Date);
  await w.q("update core.notices set questions = null, state = 'digested' where workspace_id = $1 and source = 'test:page'", [w.ws]);
  expect(await pagedSince(w.core.store.pool, w.ws, subjects, at)).toBeUndefined();
}, 30_000);

// A run stopped at its task's spend cap is the owner's setting working, not a failure: it is the task_limit the check
// already excludes, so five such rows must not become a "runs keep ending failed" upgrade problem.
test("five runs stopped by the task spend cap raise no upgrade problem", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  await opened(owner);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'fleet-steward', 'official', 'd', 'loaded')", [w.ws]);
  const agent = await w.agent("fleet-steward", false, "fleet-steward");
  const task = await w.task(agent, { title: "a task that reached its cap" });
  for (let i = 0; i < 5; i++) await failedRun(w, agent, task, `Task spend cap reached: this task's settled spend and running calls come to $21 of $20 (settings.task_usd), so its agent stops here.`);
  const now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  expect(await w.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(0);
}, 30_000);

test("five runs stopped by the install spend limit raise no upgrade problem", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  await opened(owner);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'fleet-steward', 'official', 'd', 'loaded')", [w.ws]);
  const agent = await w.agent("fleet-steward", false, "fleet-steward");
  const task = await w.task(agent, { title: "a task refused at the install limit" });
  for (let i = 0; i < 5; i++) await failedRun(w, agent, task, "the install's spend limit is reached", { kind: "failed", why: "the install's spend limit is reached", code: "spend_limit" });
  const now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  expect(await w.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(0);
}, 30_000);

test("five genuine failed runs of a module still raise its runs-failed problem", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  await opened(owner);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'fleet-steward', 'official', 'd', 'loaded')", [w.ws]);
  const agent = await w.agent("fleet-steward", false, "fleet-steward");
  const task = await w.task(agent, { title: "a task whose runs fail" });
  for (let i = 0; i < 5; i++) await failedRun(w, agent, task, "the model call ended with a 500");
  const now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  const problems = (await w.q("select body->>'fingerprint' as f from events.log where kind = 'upgrade.problem' order by 1")).map((r) => r.f);
  expect(problems).toEqual(["product-bug:upgrade-runs-fleet-steward-failed"]);
}, 30_000);

test("runs failed by a provider or network outage raise no upgrade problem; a refused request does, with its cause", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  await opened(owner);
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'fleet-steward', 'official', 'd', 'loaded')", [w.ws]);
  const agent = await w.agent("fleet-steward", false, "fleet-steward");
  const task = await w.task(agent, { title: "a task whose model calls fail" });
  // Beside the box's own envelope, which is no model call; a call may name no model.
  const lastCall = (outcome: string | null, status: number | null, provider = "openrouter") =>
    w.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, component, outcome, http_status, provider, at) values ($1, $2, $2, 'run', 'settled', 0, null, $3, $4, $5, clock_timestamp()), ($1, $2, $2 || ':box', 'run', 'settled', 0, 'sandbox', null, null, null, clock_timestamp() + interval '1 second')", [w.ws, `upgrade-problems:${attempt}`, outcome, status, provider]);
  for (let i = 0; i < 6; i++) {
    await failedRun(w, agent, task, "the harness failed: stream disconnected", { code: "harness_failed" });
    await lastCall("transient", null);
    await failedRun(w, agent, task, "the provider did not answer", { code: "provider" });
    await lastCall("ambiguous", null);
  }
  const now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  const logs = async () => (await w.q("select body->>'log' as l from events.log where kind = 'upgrade.problem'")).map((r) => r.l);
  await check.run(RELEASE, PRODUCT);
  expect(await logs()).toEqual([]);
  // The Claude plan reads any end it doesn't know as `transient`: that may be the release's.
  for (const [outcome, provider] of [["request"], ["request"], ["request"], ["transient", "claude"], ["transient", "claude"]] as const) {
    await failedRun(w, agent, task, "the harness failed: the provider refused the request", { code: "harness_failed" });
    await lastCall(outcome, 400, provider);
  }
  // A run that ended while its retry was still out did not end on the failure before it.
  await failedRun(w, agent, task, "the harness failed: codex app-server exited", { code: "harness_failed" });
  await lastCall("transient", null);
  await lastCall(null, null);
  now.setTime(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await logs()).toEqual(["6 runs ended harness_failed since the update (model_error: 5, harness_exit: 1)"]);
}, 30_000);

// 2026-12-12: a held "file it" link outlived its problem. `tell()` records an `info` notice for the digest; the digest must
// re-check it at the flush, because the update loop's last pass can be ten minutes earlier. Synthetic data.
const holdToday = (w: HostWorld) =>
  w.q("insert into core.notice_cursor (workspace_id, digest_date) values ($1, to_char(now() at time zone 'utc', 'YYYY-MM-DD')) on conflict (workspace_id) do update set digest_date = excluded.digest_date", [w.ws]);
const nextMorning = (w: HostWorld) => {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(10, 0, 0, 0);
  w.clock.offsetMs = tomorrow.getTime() - Date.now();
};
const upgradeNotices = (w: HostWorld) => w.q("select state, text from core.notices where workspace_id = $1 and source like 'core:notice:upgrade-problems:%' order by created_at", [w.ws]);

test("a held upgrade-problem notice keeps only what still stands when the digest sends", async () => {
  let upgrade: ReturnType<typeof upgradeProblems> | undefined;
  const g = await githubWorld({
    upgradeReview: (x) => {
      upgrade = upgradeProblems({ store: x.store, ws: x.ws, owner: ownerNotice(x.store, x.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: x.now, issueStatus: noIssues });
      return upgrade.revalidateNotice;
    },
  });
  close = g.close;
  const w = g.h;
  const check = upgrade!;
  const owner: Q = async (sql, p = []) => (await g.db.owner.pool.query(sql, p)).rows;
  await opened(owner);
  const refused = (name: string) =>
    owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has')", [w.ws, name]);
  await refused("kit-live");
  await refused("kit-filed");
  await refused("kit-gone");
  await check.run(RELEASE, PRODUCT);
  w.clock.offsetMs += 11 * MIN;
  await check.run(RELEASE, PRODUCT);
  await holdToday(w);
  await w.core.notices!.pass();
  // One is filed, one clears, one stays: the digest keeps only the one that still stands.
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "github", sourceId: "filed-kit", kind: "call.outcome", actor: { kind: "system" }, body: { ref: "product-bug:upgrade-module-kit-filed", outcome: "delivered", connection: "github", tool: "github_product_issue" } }));
  await owner("update core.modules set state = 'loaded', why = null where workspace_id = $1 and name = 'kit-gone'", [w.ws]);
  nextMorning(w);
  await w.core.notices!.pass();
  const kept = (await upgradeNotices(w)).filter((r) => r.state === "digested");
  expect(kept).toHaveLength(1);
  const text = decodeURIComponent(String(kept[0]?.text));
  expect(text).toContain("AidenHQ found a problem after updating");
  expect(text).toContain("Fingerprint: product-bug:upgrade-module-kit-live");
  expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-filed");
  expect(text).not.toContain("Fingerprint: product-bug:upgrade-module-kit-gone");
  // The positive control: the link that still stands is what the digest sends.
  const report = (await w.q("select text from core.notices where workspace_id = $1 and kind = 'report'", [w.ws]))[0];
  expect(String(report?.text)).toContain("Digest: 1 update");
  expect(String(report?.text)).toContain("issues/new?title=");
}, 90_000);
