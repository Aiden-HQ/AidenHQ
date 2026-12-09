import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { symmetricEncrypt } from "better-auth/crypto";
import { connectionDir } from "../src/modhost/index.ts";
import { importLegacy, pgDumpSchema, type ModuleImports } from "../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../src/settings/index.ts";
import { tableDdl } from "../src/sources/index.ts";
import { syncModuleSubscriptions } from "../src/work/index.ts";
import { world, type World } from "./fixture.ts";
import { buildLegacyMini, paperclipSnapshot, type LegacyMini } from "./fixtures/legacy-mini/index.ts";
import { emptyDb } from "./harness.ts";
import { credentialsPort, fullVault } from "./cutover-credentials.ts";

// One seeded legacy install, imported through every stage into a held core: the clean state each verification test breaks
// by one mutation. It holds an owner with a password and TOTP, one task with a comment, an open wake, three events with a
// reader, an Intake item the module port owes, a warehouse table, a connected account, and one grant.

export const KERNEL = "data/kernel/kernel.db";
export const EVENTS = "data/kernel/events.db";
export const AUTH = "data/kernel/auth/auth.db";
export const INTAKE = "data/modules/intake/intake/intake.db";
export const LANE = "data/modules/chat-lane/lane/lane.sqlite";
const PUSH = "data/modules/channel-push/push/push.sqlite";
const SLACK = "data/modules/slack/slack-live/slack-live.sqlite";
const STORES = [KERNEL, EVENTS, AUTH, INTAKE, LANE, PUSH, SLACK];
export const LEGACY_SECRET = "legacy-auth-secret-0123456789abcdefghijklmno";
export const TOTP_SECRET = "abcdefghijklmnopqrstuvwxyz012345";
export const CONN = "attesting";
export const ACCT = "acct";
export const LEGACY_SHA = "99ea8dc33df18fbcbd8c89bc26dafae727fb2e09";
export const VAPID = "data/modules/channel-push/push/vapid.json";
export const VAPID_PAIR = { publicKey: "BLegacyPublicKey", privateKey: "legacy-private-key" };
const at = "2026-11-01T10:00:00.000Z";

export type Imported = Awaited<ReturnType<typeof importedWorld>>;

export async function importedWorld() {
  const legacy = await emptyDb();
  let opened = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w: World = await world({ reopen: { whenOpen: () => gate, isOpen: () => opened } });
  void release;
  const mini: LegacyMini = buildLegacyMini({ stores: STORES });
  const pc = { work: randomUUID(), user: "pcuser-1", chief: randomUUID(), eng: randomUUID(), issue: randomUUID(), comment: randomUUID() };
  const file = (rel: string, text: string) => {
    mkdirSync(dirname(join(mini.root, rel)), { recursive: true });
    writeFileSync(join(mini.root, rel), text);
  };

  // The new core as the loader leaves it: agents, one tool and its grant, the warehouse table, the module's source.
  await w.q("delete from core.users where workspace_id = $1 and role = 'owner'", [w.ws]);
  const chief = await w.agent("chief-of-staff");
  const eng = await w.agent("engineer");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write'), ($1, 'chat', 'delete', 'destructive')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, eng]);
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]));
  await w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'mail', 'intake', 'src_mail', now()) on conflict do nothing", [w.ws]);
  await w.db.owner.pool.query("create schema src_tst");
  for (const sql of tableDdl("src_tst", { name: "item", cols: { id: "text", body: "text" }, key: ["id"], tracked: ["body"] })) await w.db.owner.pool.query(sql);
  await legacy.store.tx((tx) =>
    tx.query(`create schema src_meta; create sequence src_meta.seq;
      create schema src_tst; create table src_tst.item (id text primary key, body text, seq bigint not null default nextval('src_meta.seq'));
      insert into src_tst.item (id, body, seq) select 'i' || g, 'text ' || g, g from generate_series(1, 5) g;
      select setval('src_meta.seq', 5)`),
  );

  // Legacy: config, the owner's account, Paperclip's rows, the kernel's owed work, the events and Intake.
  file("config/paperclip.yaml", "company:\n  name: work\n");
  file("config/grants/grants.json", JSON.stringify({ agents: { [pc.chief]: { key: "chief-of-staff", tools: {} }, [pc.eng]: { key: "engineer", tools: { chat: ["send"] } } } }));
  // The owner's own grant (an override), the only kind the import carries and the verify holds to legacy.
  file(".env", "AIDENHQ_INSTANCE_DIR=instance\n");
  file("instance/instance.yaml", "overrides:\n  agents:\n    engineer:\n      connections:\n        chat: [send]\n");
  file("data/kernel/auth/auth.secret", `${LEGACY_SECRET}\n`);
  mini.insert(AUTH, "user", { id: "legacyOwner", name: "Owner", email: "owner@example.test", emailVerified: 1, image: null, createdAt: at, updatedAt: at, role: "admin", banned: null, banReason: null, banExpires: null, twoFactorEnabled: 1, owner: 1 });
  mini.insert(AUTH, "account", {
    id: "acc-owner", accountId: "legacyOwner", providerId: "credential", userId: "legacyOwner", password: await Bun.password.hash("pw", { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 }), createdAt: at, updatedAt: at,
  });
  mini.insert(AUTH, "twoFactor", {
    id: "tf-owner", userId: "legacyOwner", verified: 1, failedVerificationCount: 0, lockedUntil: null,
    secret: await symmetricEncrypt({ key: LEGACY_SECRET, data: TOTP_SECRET }), backupCodes: await symmetricEncrypt({ key: LEGACY_SECRET, data: "[]" }),
  });
  mini.insert(AUTH, "session", { id: "s-owner", token: "owner-session", userId: "legacyOwner", expiresAt: "2099-01-01T00:00:00.000Z", createdAt: at, updatedAt: at, ipAddress: null, userAgent: null, impersonatedBy: null });
  await w.db.owner.tx(async (tx) => {
    await paperclipSnapshot(tx, "cutover_pc");
    await tx.query("insert into cutover_pc.companies (id, name, status, issue_prefix) values ($1, 'work', 'active', 'WOR')", [pc.work]);
    await tx.query(`insert into cutover_pc."user" (id, name, email) values ($1, 'Owner', 'Owner@Example.test')`, [pc.user]);
    for (const [id, name, key] of [[pc.chief, "Aiden", "chief-of-staff"], [pc.eng, "Engineer", "engineer"]] as const)
      await tx.query("insert into cutover_pc.agents (id, company_id, name, status, metadata, created_at) values ($1, $2, $3, 'idle', $4, now())", [id, pc.work, name, JSON.stringify({ setupKey: `aidenhq:${key}` })]);
    await tx.query(
      `insert into cutover_pc.issues (id, company_id, issue_number, identifier, title, description, status, assignee_agent_id, created_by_user_id, created_at, updated_at)
       values ($1, $2, 1, 'WOR-1', 'task 1', 'body', 'todo', $3, $4, now() - interval '2 days', now() - interval '1 day')`,
      [pc.issue, pc.work, pc.eng, pc.user],
    );
    await tx.query("insert into cutover_pc.issue_comments (id, company_id, issue_id, author_user_id, body, created_at) values ($1, $2, $3, $4, 'please ship', now() - interval '1 day')", [pc.comment, pc.work, pc.issue, pc.user]);
  });
  mini.insert(KERNEL, "wakes", { key: "w1", task: pc.issue, agent: pc.eng, cause: "ping", at: Date.now() - 60_000, state: "open" });
  // A claimed wake owed at the same minute on the same task: the core keeps one wake per task, agent and minute.
  mini.insert(KERNEL, "wakes", { key: "w-same-minute", task: pc.issue, agent: pc.eng, cause: "comment", at: Date.now() - 30_000, state: "claimed" });
  for (let i = 0; i < 3; i++)
    mini.insert(EVENTS, "events", {
      seq: 10 + i, connection: CONN, resource: "D1", id: `m${i}`, object: `m${i}`, kind: "message", author: "U9", bot: 0, held: 0, release: "",
      body: JSON.stringify({ resource: "D1", id: `m${i}`, kind: "message", text: "hi", author: "U9" }), at: Date.now() - 60_000,
    });
  mini.insert(EVENTS, "readers", { reader: `module:watcher:${CONN}`, sel: "{}", acked: 11, at: Date.now() });
  mini.insert(LANE, "lane_wakes", { agent: "engineer", due_at: Date.now() + 3_600_000, note: "check back", conversation: "c", task: null, created_at: Date.now() });
  mini.insert(PUSH, "device", { id: "d1", endpoint: "https://push.example.test/d1", p256dh: "k", auth: "a", label: "phone", created: at });
  mini.insert(SLACK, "pair_owner", { id: 1, user_id: "USLACK", channel: "D1", paired_at: Date.now() });
  // Run history: one finished job in the window with its runner log, one older than the window.
  const logs = mkdtempSync(join(tmpdir(), "runner-logs-"));
  const item = (n: number, item: Record<string, unknown>) => JSON.stringify({ method: "item/completed", params: { item: { id: `i${n}`, completedAtMs: Date.now() - 3_600_000 + n, ...item } } });
  writeFileSync(join(logs, "WOR-1-1.log"), ["# header", item(1, { type: "agentMessage", text: "looking" }), item(2, { type: "mcpToolCall", server: "chat", tool: "send", arguments: { text: "hi" }, result: { content: [{ type: "text", text: "sent" }] } }), ""].join("\n"));
  const job = (id: string, at: number, log: string) => ({ id, module: "dispatch", agent: pc.eng, task: pc.issue, engine: "codex-openrouter", pid: 1, log, dir: "/x", at, jobcaps: "[]", observing: 0, live_input: 0, state: "done", exit: 0, final: "done it", ended: at + 1000 });
  mini.insert(KERNEL, "jobs", job("j-recent", Date.now() - 3_600_000, "/home/legacy/.local/state/aidenhq-runner/logs/WOR-1-1.log"));
  mini.insert(KERNEL, "jobs", job("j-old", Date.now() - 40 * 86_400_000, "/home/legacy/.local/state/aidenhq-runner/logs/WOR-1-0.log"));
  // Legacy's vault (a copy, as the cutover hands it over) and channel-push's VAPID pair.
  const legacyVault = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  writeFileSync(join(legacyVault, "openrouter_key"), "sk-or-legacy\n");
  writeFileSync(join(legacyVault, "github_token"), "ghp-legacy\n");
  mkdirSync(join(legacyVault, "modules", "github", "github-app"), { recursive: true });
  writeFileSync(join(legacyVault, "modules", "github", "github-app", "app_id"), "12345\n");
  file(VAPID, JSON.stringify(VAPID_PAIR));
  file("data/applied-product", `${LEGACY_SHA}\n`);
  mini.insert(INTAKE, "pending", { id: "p1", conv: "slack:C1:1.0", refs: "[]", bytes: 1, low: 0, state: "offered", at: Date.now() });

  // The module host: every store goes to a module that declares it; Intake reports its offered item as an owed obligation
  // and one account's cursor.
  const dir = mkdtempSync(join(tmpdir(), "legacy-stage-"));
  const modules: ModuleImports = {
    files: () => STORES,
    warehouse: () => ({}),
    stage: () => ({ dir, at: "/legacy" }),
    invoke: async (module) => ({
      ok: true,
      value:
        module === "intake"
          ? {
              counts: { pending: 1 },
              cursors: [{ source: "mail", account: "a@x.test", scope: "inbox", cursor: { kind: "token", token: "h1" }, liveSince: "2026-11-01T00:00:00Z", everyMs: 60_000, historyDays: 7, retire: "keep" }],
              obligations: [{ legacyRef: "p1", key: "pending:p1", state: "pending.offered", file: INTAKE }],
            }
          : { counts: {} },
    }),
  };
  const src = { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: legacy.url };
  const vault = fullVault();
  vault.put("auth_secret", LEGACY_SECRET);
  // The module host's credentials entries over no module: the world's legacy vault holds no sign-in the new core reads.
  const credentials = await credentialsPort({ store: w.core.store, ws: w.ws, vault, manifests: [] });
  const stage = (s: "pre" | "final" | "tail") =>
    importLegacy(w.core.store, w.db.owner, src, s, {
      now: () => new Date(),
      settings: createSettings(w.core.store, NO_MODULES),
      dumpSchema: pgDumpSchema,
      ownerEmail: "owner@example.test",
      work: { engine: w.core.engine, now: () => new Date(), attests: (c) => c === CONN },
      writes: w.core.writes,
      modules,
      connections: { [CONN]: { source: "test", account: ACCT } },
      runnerLogs: logs,
      vault,
      credentials,
      ...(s === "tail" ? { legacyVault } : {}),
    });
  await stage("pre");
  await stage("final");
  await stage("tail");

  // A connected account whose token the vault holds.
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'watcher', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'chat', 'watcher', '{}', 'connected')", [w.ws]);
  await w.q("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, 'chat', 'me', true)", [w.ws]);
  vault.put(`${connectionDir(w.ws, "chat")}/me.json`, JSON.stringify({ access_token: "tok", refresh_token: "r" }));
  void opened;
  return {
    w,
    mini,
    src,
    vault,
    pc,
    legacy,
    q: w.q,
    owner: w.db.owner,
    // What the import stages were given, for a test that runs one again (the cutover's control).
    deps: { modules, logs, legacyVault, credentials, connections: { [CONN]: { source: "test", account: ACCT } } },
    async close() {
      mini.close();
      await w.close();
      await legacy.drop();
    },
  };
}
