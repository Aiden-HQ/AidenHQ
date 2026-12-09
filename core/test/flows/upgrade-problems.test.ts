import { afterEach, expect, test } from "bun:test";
import { append, fileDeploySettled } from "../../src/events/index.ts";
import { ownerNotice, upgradeProblems } from "../../src/lifecycle/index.ts";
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
  const refused = (name: string) => owner("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has')", [h.ws, name]);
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
  // Once a release from upstream-org/product settles, the next problem is filed there, on the same subscription, and the owner
  // hears nothing more.
  await fileDeploySettled(h.core.store, h.ws, { release: RELEASE, product: PRODUCT, previous: null, at: new Date(), repo: "upstream-org/product" });
  await refused("kit2");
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
  expect(await h.q("select 1 from events.log where kind = 'upgrade.problem'")).toHaveLength(2);
  expect(await notices()).toBe(1);
}, 90_000);

test("with no filer the owner gets each problem once as a link, and nothing names the install", async () => {
  const w = await world();
  close = w.close;
  const owner: Q = async (sql, p = []) => (await w.db.owner.pool.query(sql, p)).rows;
  // Owner data the check must never pass on: a local module's name and error, a setting's value, an org in a grant's reason.
  const secret = ["acme-ledger", "ada@acme.test", "10.1.2.3", "acme-private", "acme_private"];
  // The chat connection said connected before the release opened (the check's first release: no kept set) and asks for a
  // sign-in after it.
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "chat:x", kind: "connection.status", actor: { kind: "system" }, body: { connection: "chat", module: "chat", status: "connected" } }));
  await owner("update events.log set at = now() - interval '2 hours' where source_id = 'chat:x'");
  await opened(owner);
  await owner(
    `insert into core.modules (workspace_id, name, tier, digest, state, why) values
       ($1, 'kit', 'official', 'd', 'refused', 'agent kit lists skill other.thing, which no loaded module has: setting kit_url is "https://acme-private.example"'),
       ($1, 'acme-ledger', 'local', 'd', 'refused', 'agent ledger reports to ada@acme.test at 10.1.2.3'),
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
  await owner("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'chat', 'chat', '{}', 'needs_connect')", [w.ws]);
  let now = new Date();
  const check = upgradeProblems({ store: w.core.store, ws: w.ws, owner: ownerNotice(w.core.store, w.ws, "info"), decl: (k) => (k === "chat_mode" ? "chat" : undefined), repo: () => "Aiden-HQ/AidenHQ", now: () => now });
  await check.run(RELEASE, PRODUCT);
  const problems = (await w.q("select body from events.log where kind = 'upgrade.problem' order by source_id")).map((r) => r.body as { fingerprint: string });
  expect(problems.map((p) => p.fingerprint).sort()).toEqual([
    "product-bug:upgrade-connection-chat",
    "product-bug:upgrade-grant-local",
    "product-bug:upgrade-module-kit",
    "product-bug:upgrade-module-local",
    "product-bug:upgrade-setting-chat",
    "product-bug:upgrade-setting-undeclared",
  ]);
  for (const s of secret) expect(JSON.stringify(problems)).not.toContain(s);
  // Within the wait nobody is told; past it, the notices hold every link, each ending with its fingerprint; then never again.
  expect(await w.q("select 1 from events.log where kind = 'notice.owner'")).toHaveLength(0);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  const notices = await w.q("select body from events.log where kind = 'notice.owner'");
  const text = JSON.stringify(notices.map((n) => n.body));
  for (const p of problems) expect(text).toContain(encodeURIComponent(`Fingerprint: ${p.fingerprint}`));
  expect(text).toContain("https://github.com/Aiden-HQ/AidenHQ/issues/new?title=");
  for (const s of secret) expect(decodeURIComponent(text)).not.toContain(s);
  now = new Date(now.getTime() + 11 * MIN);
  await check.run(RELEASE, PRODUCT);
  expect(await w.q("select 1 from events.log where kind = 'notice.owner'")).toHaveLength(notices.length);
}, 60_000);
