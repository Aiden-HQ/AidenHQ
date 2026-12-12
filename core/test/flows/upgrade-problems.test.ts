import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { append, fileDeploySettled, pagedSince, recordNotice } from "../../src/events/index.ts";
import { ownerNotice, upgradeProblems } from "../../src/lifecycle/index.ts";
import { credentialStore, netPolicy, resolveConnections, type Registry } from "../../src/modhost/index.ts";
import { fileVault } from "../file-vault.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { world, type World } from "../fixture.ts";
import { githubWorld, type GithubWorld } from "../github-world.ts";
import { until } from "../until.ts";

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

/** A failed attempt of `agent` on `task`, with its own work item so the attempts' foreign keys hold. */
let attempt = 0;
const failedRun = async (w: World, agent: string, task: string, why: string) => {
  const item = `upgrade-problems:${++attempt}`;
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [w.ws, item, agent, task]);
  await w.q(
    `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, started_at, ended_at, why)
     values ($1, $2, $3, $4, $2, $5, 'owner', 'failed', 1, now() - interval '10 minutes', now() - interval '10 minutes', $6)`,
    [w.ws, item, agent, task, item, why],
  );
};

test("a problem is filed once on the repository the release came from; before any release settled the owner gets the link", async () => {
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
  const check = upgradeProblems({ store: h.core.store, ws: h.ws, owner: ownerNotice(h.core.store, h.ws, "info"), repo: () => "upstream-org/product", now: () => now });
  // The owner's own product repo is elsewhere: upgrade reports never go there.
  await g.setting("github_product_repo", "owner-org/fork");
  // No release has settled yet, so where it came from is unknown: the tool refuses, and past the wait the owner gets the link.
  await refused("kit");
  await check.run(RELEASE, PRODUCT);
  await until("the refused call's outcome", async () => (await outcomes("refused")) === 1 || undefined, 20_000);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await notices()).toBe(1);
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
  const recorded = (await h.q("select body->>'fingerprint' as f from events.log where kind = 'upgrade.problem' order by 1")).map((r) => r.f);
  expect(recorded).toEqual(["product-bug:upgrade-module-kit", "product-bug:upgrade-module-kit2"]);
  const info = await h.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info'");
  expect(info).toHaveLength(1);
  expect(JSON.stringify(info)).not.toContain("acme-ledger");
  expect(JSON.stringify(info)).not.toContain("probe");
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
  const problems = (await w.q("select body from events.log where kind = 'upgrade.problem' order by source_id")).map((r) => r.body as { fingerprint: string });
  expect(problems.map((p) => p.fingerprint).sort()).toEqual([
    "product-bug:upgrade-connection-chat",
    "product-bug:upgrade-module-kit",
    "product-bug:upgrade-settings-chat",
    "product-bug:upgrade-settings-local",
  ]);
  for (const s of secret) expect(JSON.stringify(problems)).not.toContain(s);
  // The local module's refusal, and the official name a third-party folder claims, are the install's own: told by module-compat.ts,
  // never filed and never an owner notice here. The lost chat sign-in is paged at once. Within the wait no
  // link is sent; past it, the notices hold every link, each ending with its fingerprint; then never again.
  const info = "select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info' order by position";
  expect((await w.q("select body->>'subject' as s from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).map((r) => r.s)).toEqual(["connection:chat"]);
  expect(await w.q(info)).toHaveLength(0);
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

// 2026-12-09: Slack, connected under the release before, lost its sign-in half an hour into the next one (its 12-hour token ran
// out and the vendor would not renew it). The token file stayed; only the owner could sign in again. The check pages them once,
// as the sign-in Slack's user connection borrows; a sign-in an agent already paged them about, or one they disconnected
// themselves, is not paged.
test("a sign-in lost after an update pages the owner once, as its lender, unless they were already paged about it", async () => {
  const w = await world();
  const vendor = oauthServer();
  close = async () => {
    vendor.stop();
    await w.close();
  };
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  const oauth = { kind: "mcp", url: `${vendor.base}/mcp`, auth: { kind: "oauth" } };
  const connections = {
    chat: { title: "Chat", transport: oauth },
    chat_user: { title: "Chat (you)", transport: { kind: "mcp", url: `${vendor.base}/mcp-user`, auth: { kind: "credential", credential: "chat" } } },
    mail: { title: "Mail", transport: { ...oauth, url: `${vendor.base}/mail` } },
    mail_user: { title: "Mail (you)", transport: { kind: "mcp", url: `${vendor.base}/mail-user`, auth: { kind: "credential", credential: "mail" } } },
    docs: { title: "Docs", transport: { ...oauth, url: `${vendor.base}/docs` } },
  };
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'chat', 'official', 'd', 'loaded')", [w.ws]);
  for (const [name, c] of Object.entries(connections)) await owner("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'chat', $3, 'needs_connect')", [w.ws, name, JSON.stringify(c.transport)]);
  const resolved = resolveConnections([{ name: "chat", tier: "official", manifest: { title: "Chat", connections } } as never], () => undefined);
  const registry = { connection: (n: string) => resolved.get(n), modules: new Map() } as unknown as Registry;
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-upgrade-vault-")));
  const net = netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  const creds = credentialStore({ store: w.core.store, ws: w.ws, vault, registry, net, wait: async () => undefined });
  // Both sign-ins are connected under the release before; each token has run out and waits for its refresh.
  for (const name of ["chat", "mail", "docs"]) {
    const issued = vendor.seed();
    await creds.put(name, "default", { access_token: issued.access_token, refresh_token: issued.refresh_token, client_id: "client-test", token_endpoint: `${vendor.base}/token`, expires_at: Date.now() - 1 });
  }
  const status = async () => Object.fromEntries((await w.q("select name, status from core.connections order by name")).map((r) => [String(r.name), String(r.status)]));
  expect(await status()).toEqual({ chat: "connected", chat_user: "connected", docs: "connected", mail: "connected", mail_user: "connected" });
  await owner("insert into core_meta.reopened (release, at) values ($1, now())", [RELEASE]);
  // The new release runs; the vendor refuses to renew: the token file stays, the grant is dead, and both lapse.
  vendor.cfg.revoked = true;
  expect(await creds.get("chat")).toBeUndefined();
  expect(await creds.get("mail")).toBeUndefined();
  expect(vault.get(`connections/${w.ws}/chat/default.json`)).toBeDefined();
  // The owner disconnects docs themselves: their own word, not the update's loss.
  await creds.remove("docs", "default");
  expect(await status()).toEqual({ chat: "needs_connect", chat_user: "needs_connect", docs: "needs_connect", mail: "needs_connect", mail_user: "needs_connect" });
  // An agent already paged the owner about mail, and the channel delivered it: one page for the sign-in its user connection borrows.
  await owner(
    "insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values ($1, 'test:mail-page', 'alert', 'Mail needs connecting again.', 'mail-page', 'delivered', 'connection:mail_user', '{}')",
    [w.ws],
  );
  let now = new Date(Date.now() + 31 * MIN);
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  const alerts = async () => (await w.q("select body from events.log where kind = 'notice.owner' and source = 'core' and body->>'kind' = 'alert'")).map((r) => r.body);
  await check.run(RELEASE, PRODUCT);
  // Every lost connection is still a problem to file; the owner is paged once, for the sign-in they must redo.
  const fingerprints = (await w.q("select body->>'fingerprint' as f from events.log where kind = 'upgrade.problem' order by 1")).map((r) => r.f);
  expect(fingerprints).toEqual(["product-bug:upgrade-connection-chat", "product-bug:upgrade-connection-chat-user", "product-bug:upgrade-connection-docs", "product-bug:upgrade-connection-mail", "product-bug:upgrade-connection-mail-user"]);
  expect(await alerts()).toEqual([
    { kind: "alert", subject: "connection:chat", text: `chat stopped working after the update to ${RELEASE}: it was connected before and needs connecting again now. Only you can sign in: Settings → Connections → chat → Connect.` },
  ]);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await alerts()).toHaveLength(1);
  // Its channel timed out, so `notify` marked the send unknown and stopped: a later pass records a new alert rather than reusing
  // the lost event's id and leaving the owner unpaged.
  const first = (await w.q("select source, source_id from events.log where kind = 'notice.owner' and source = 'core' and body->>'subject' = 'connection:chat'"))[0];
  await w.q(
    "insert into core.notices (workspace_id, source, kind, text, dedupe_key, state, subject, channels) values ($1, $2, 'alert', 'chat stopped working.', 'chat-lost', 'unknown', 'connection:chat', '{}')",
    [w.ws, `${String(first?.source)}:${String(first?.source_id)}`],
  );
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
