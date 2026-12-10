import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { append, fileDeploySettled, pagedSince, recordNotice } from "../../src/events/index.ts";
import { ownerNotice, upgradeProblems } from "../../src/lifecycle/index.ts";
import { credentialStore, netPolicy, type Registry } from "../../src/modhost/index.ts";
import { fileVault } from "../file-vault.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { world } from "../fixture.ts";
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
  const check = upgradeProblems({ store: h.core.store, ws: h.ws, owner: ownerNotice(h.core.store, h.ws, "info"), decl: () => undefined, repo: () => "upstream-org/product", now: () => now });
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
  // local module beside it is told to the owner, never filed.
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
  expect(info).toHaveLength(3);
  expect(info.filter((n) => String((n.body as { text?: string }).text).includes("acme-ledger"))).toHaveLength(1);
  expect(info.filter((n) => String((n.body as { text?: string }).text).includes("probe"))).toHaveLength(1);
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
  await owner(
    `insert into cutover.report (workspace_id, kind, ref, why, stage) values
       ($1, 'setting', 'chat_mode', 'chat_mode: must match ^x$ (was "acme-private" for ada@acme.test)', 'final'),
       ($1, 'setting', 'acme_private_key', 'no module declares this setting in the new core: not carried', 'final'),
       ($1, 'setting', 'timezone', 'a host setting: the cutover verb carries the host''s own configuration', 'final'),
       ($1, 'grant', 'ledger:acme-private', 'refused: beyond what acme-private allows this agent', 'final'),
       ($1, 'account', 'ada@acme.test:credential', 'dropped: not carried', 'final')`,
    [w.ws],
  );
  await owner("insert into core.connections (workspace_id, name, module, transport, status, last_ok_at) values ($1, 'chat', 'chat', '{}', 'needs_connect', now() - interval '2 hours')", [w.ws]);
  // An optional extra that stopped is the fleet's, never the owner's: no page and no upgrade problem for it.
  await owner("update events.log set at = now() - interval '2 hours' where source_id = 'extra:x'");
  await owner("insert into core.connections (workspace_id, name, module, transport, status, last_ok_at, optional) values ($1, 'extra', 'chat', '{}', 'needs_connect', now() - interval '2 hours', true)", [w.ws]);
  let now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), decl: (k) => (k === "chat_mode" ? "chat" : undefined), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  const problems = (await w.q("select body from events.log where kind = 'upgrade.problem' order by source_id")).map((r) => r.body as { fingerprint: string });
  expect(problems.map((p) => p.fingerprint).sort()).toEqual([
    "product-bug:upgrade-connection-chat",
    "product-bug:upgrade-grant-local",
    "product-bug:upgrade-module-kit",
    "product-bug:upgrade-setting-chat",
    "product-bug:upgrade-setting-undeclared",
  ]);
  for (const s of secret) expect(JSON.stringify(problems)).not.toContain(s);
  // The local module's refusal, and the official name a third-party folder claims, are the owner's own: told at once and
  // never filed. Their loader text (a path, an address) stays on their Modules pages; the notice names the module and where
  // it shows. The lost chat sign-in is paged at once. Within the wait no link is sent; past it, the notices hold every link,
  // each ending with its fingerprint; then never again.
  const info = "select body from events.log where kind = 'notice.owner' and body->>'kind' = 'info' order by position";
  expect((await w.q("select body->>'subject' as s from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).map((r) => r.s)).toEqual(["connection:chat"]);
  const first = await w.q(info);
  expect(first).toHaveLength(2);
  const localText = String((first[0]?.body as { text?: string } | undefined)?.text ?? "");
  expect(localText).toContain("acme-ledger");
  expect(localText).toContain("local");
  expect(localText).toContain(RELEASE);
  expect(localText).toContain("Modules");
  expect(localText).not.toContain("agent ledger reports to ada@acme.test at 10.1.2.3");
  const reservedText = String((first.find((n) => String((n.body as { text?: string }).text).includes("probe"))?.body as { text?: string } | undefined)?.text ?? "");
  expect(reservedText).toContain("probe");
  expect(reservedText).toContain("official names are reserved");
  expect(reservedText).toContain(RELEASE);
  expect(reservedText).not.toContain("/srv/acme-private");
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  const notices = await w.q(info);
  const links = notices.filter((n) => String((n.body as { text?: string }).text).includes("issues/new?title="));
  const text = JSON.stringify(links.map((n) => n.body));
  for (const p of problems) expect(text).toContain(encodeURIComponent(`Fingerprint: ${p.fingerprint}`));
  expect(text).toContain("https://github.com/Aiden-HQ/AidenHQ/issues/new?title=");
  for (const s of secret) expect(decodeURIComponent(text)).not.toContain(s);
  // The notices are the install's own: one names the local module, never its loader text, which the public links never do.
  expect(notices.filter((n) => String((n.body as { text?: string }).text).includes("acme-ledger"))).toHaveLength(1);
  expect(notices.filter((n) => String((n.body as { text?: string }).text).includes("ada@acme.test"))).toHaveLength(0);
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
  const oauth = { kind: "mcp", url: `${vendor.base}/mcp`, auth: { oauth: {} } };
  const connections = {
    chat: { title: "Chat", transport: oauth },
    chat_user: { title: "Chat (you)", transport: { kind: "mcp", url: `${vendor.base}/mcp-user`, auth: { credential: "chat" } } },
    mail: { title: "Mail", transport: { ...oauth, url: `${vendor.base}/mail` } },
    mail_user: { title: "Mail (you)", transport: { kind: "mcp", url: `${vendor.base}/mail-user`, auth: { credential: "mail" } } },
    docs: { title: "Docs", transport: { ...oauth, url: `${vendor.base}/docs` } },
  };
  await owner("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'chat', 'official', 'd', 'loaded')", [w.ws]);
  for (const [name, c] of Object.entries(connections)) await owner("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'chat', $3, 'needs_connect')", [w.ws, name, JSON.stringify(c.transport)]);
  const registry = { ownerOf: (n: string) => (n in connections ? { name: "chat", manifest: { title: "Chat", connections } } : undefined), modules: new Map() } as unknown as Registry;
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
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), decl: () => undefined, repo: () => "Aiden-HQ/AidenHQ", now: () => now });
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
