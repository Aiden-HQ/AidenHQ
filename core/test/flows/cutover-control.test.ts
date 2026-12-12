import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { accountsLive, askKernel, LEGACY_VAPID, postReport, runStage, serveCutover, signinCheck, stageCopy, type ControlDeps, type ModuleImports } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { connectionStatusPort } from "../../src/board/index.ts";
import { PROVIDER_CONNECTIONS, providerSignin } from "../../src/models/index.ts";
import { statusWriter } from "../../src/modhost/index.ts";
import { seedProviders } from "../../src/runtime/index.ts";
import { AUTH, CONN, dropImportedTemplate, importedWorld, KERNEL, LEGACY_SHA, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

let open: Imported | undefined;
let stop: (() => void) | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  stop?.();
  stop = undefined;
  await open?.close();
  open = undefined;
});

const vaultDir = mkdtempSync(join(tmpdir(), "core-vault-"));
function control(i: Imported, o: { isOpen?: boolean; failing?: string } = {}): ControlDeps {
  return {
    vaultDir, release: { sha: LEGACY_SHA },
    ws: i.w.ws, store: i.w.core.store, owner: i.owner, settings: createSettings(i.w.core.store, NO_MODULES), writes: i.w.core.writes, modules: i.deps.modules, vault: i.vault,
    work: { engine: i.w.core.engine, now: () => new Date(), attests: (c) => c === CONN },
    isOpen: () => o.isOpen ?? false,
    credentials: i.deps.credentials,
    signin: { serves: (c) => c !== "openrouter", ownService: () => false, check: async (c) => (c === o.failing ? { ok: false as const, problem: "token revoked", fix: "reconnect" } : { ok: true as const }) },
    now: () => new Date(),
  };
}

describe("the cutover's kernel verbs", () => {
  test("stage-copy carries the stores, files, instance and logs the import reads, and skips what the map drops whole", async () => {
    open = await importedWorld();
    const root = open.mini.root;
    mkdirSync(join(root, "data/paperclip/home"), { recursive: true });
    cpSync(join(root, AUTH), join(root, "data/paperclip/home/state.db"));
    const instance = mkdtempSync(join(tmpdir(), "instance-"));
    writeFileSync(join(instance, "instance.yaml"), "product: x\n");
    writeFileSync(join(root, ".env"), `SECRET=nope\nAIDENHQ_INSTANCE_DIR=${instance}\nAIDENHQ_INSTANCE_REPO=acme/instance\nAIDENHQ_PRODUCT_REPO=acme/product\nBOARD_LAN_URL=https://agents.example-tail.ts.net:8443 # the board\n`);
    const to = mkdtempSync(join(tmpdir(), "staged-"));
    const logsTo = mkdtempSync(join(tmpdir(), "staged-logs-"));
    const out = await stageCopy({ from: root, to, logsFrom: open.deps.logs, logsTo, now: new Date() });
    expect(out.logs).toBe(1);
    expect(existsSync(join(to, KERNEL))).toBe(true);
    expect(existsSync(join(to, "data/paperclip/home/state.db"))).toBe(false);
    expect(readFileSync(join(to, LEGACY_VAPID), "utf8")).toBe(readFileSync(join(root, LEGACY_VAPID), "utf8"));
    expect(readFileSync(join(to, ".env"), "utf8")).toBe("AIDENHQ_INSTANCE_DIR=instance\nAIDENHQ_INSTANCE_REPO=acme/instance\nAIDENHQ_PRODUCT_REPO=acme/product\nBOARD_LAN_URL=https://agents.example-tail.ts.net:8443\n");
    expect(readFileSync(join(to, "instance/instance.yaml"), "utf8")).toBe("product: x\n");
    expect(existsSync(join(logsTo, "WOR-1-1.log"))).toBe(true);
    // A log already copied is kept.
    expect((await stageCopy({ from: root, to: mkdtempSync(join(tmpdir(), "staged-")), logsFrom: open.deps.logs, logsTo, now: new Date() })).logs).toBe(0);
  });

  test("a stage asked over the socket runs in the kernel, removes its vault copy, and is refused once the core is open", async () => {
    open = await importedWorld();
    const sock = join(mkdtempSync(join(tmpdir(), "ctl-")), "cutover.sock");
    const vaultCopy = join(vaultDir, "cutover-legacy");
    cpSync(open.deps.legacyVault, vaultCopy, { recursive: true });
    const connections = join(mkdtempSync(join(tmpdir(), "conn-")), "connections.json");
    writeFileSync(connections, JSON.stringify(open.deps.connections));
    const deps = control(open);
    stop = serveCutover(sock, deps).stop;
    const req = { stage: "tail", from: open.src.root, warehouseUrl: open.src.warehouseUrl, runnerLogs: open.deps.logs, connections, legacyVault: vaultCopy };
    const out = (await askKernel(sock, "/import", req)) as { report: { stage: string } };
    expect(out.report.stage).toBe("tail");
    expect(existsSync(vaultCopy)).toBe(false);
    stop();
    stop = serveCutover(sock, { ...deps, isOpen: () => true }).stop;
    await expect(askKernel(sock, "/import", { ...req, legacyVault: undefined, stage: "final" })).rejects.toThrow("the kernel is open");
  });

  test("an open kernel runs a module's warehouse import again over the socket, from a copy of legacy's warehouse, and only that kind", async () => {
    open = await importedWorld();
    const legacy = new pg.Client({ connectionString: open.src.warehouseUrl });
    await legacy.connect();
    await legacy.query("create schema src_sec; create table src_sec.verdict (finding_id text, verdict text); insert into src_sec.verdict values ('f1', 'confirmed'), ('f2', 'not-affected')");
    await legacy.end();
    const dir = mkdtempSync(join(tmpdir(), "legacy-stage-"));
    let value: unknown = { counts: { verdict: { read: 2, carried: 2 } }, notes: ["2 applied"], dropped: [{ table: "x", why: "derived" }] };
    const seen: unknown[] = [];
    const modules: ModuleImports = {
      modules: () => [],
      files: (m) => (m === "files" ? ["data/x.db"] : undefined),
      warehouse: () => ({ sec: ["src_sec.verdict"], files: ["src_sec.verdict"] }),
      stage: (m) => (m === "sec" || m === "files" ? { dir, at: "/legacy" } : undefined),
      invoke: async (_m, input) => {
        const i = input as { files: unknown[]; warehouse: Record<string, string> };
        // The worker reads the table staged in its slot, as at the cutover.
        const db = new DatabaseSync(join(dir, "sec", "warehouse", "src_sec.verdict"), { readOnly: true });
        seen.push({ files: i.files, at: i.warehouse["src_sec.verdict"], rows: db.prepare("select row from rows").all().map((r) => JSON.parse(String(r.row))) });
        db.close();
        return { ok: true, value };
      },
    };
    const sock = join(mkdtempSync(join(tmpdir(), "ctl-")), "cutover.sock");
    stop = serveCutover(sock, { ...control(open, { isOpen: true }), modules }).stop;
    const ask = (module: string) => askKernel(sock, "/reimport", { module, warehouseUrl: open?.src.warehouseUrl });
    expect(await ask("sec")).toEqual({ ok: true, counts: { verdict: { read: 2, carried: 2, skipped: {} } }, notes: ["2 applied", "dropped x: derived"] });
    expect(seen).toEqual([{ files: [], at: "/legacy/sec/warehouse/src_sec.verdict", rows: [{ finding_id: "f1", verdict: "confirmed" }, { finding_id: "f2", verdict: "not-affected" }] }]);
    expect(existsSync(join(dir, "sec"))).toBe(false);
    // What only the cutover carries stops the run by name, as does a module that also reads legacy files or claims no table.
    value = { counts: {}, cursors: [{ source: "mail", account: "a", scope: "inbox", cursor: { kind: "token", token: "1" }, liveSince: "2026-11-01T00:00:00Z", everyMs: 1, historyDays: 0, retire: "keep" }] };
    await expect(ask("sec")).rejects.toThrow(/returned source cursors, which only the cutover carries/);
    // No verification follows a re-run: one that lost rows says so.
    value = { counts: { verdict: { read: 3, carried: 2 } } };
    await expect(ask("sec")).rejects.toThrow(/verdict read 3, carried 2/);
    await expect(ask("files")).rejects.toThrow(/also reads legacy files/);
    await expect(ask("intake")).rejects.toThrow(/declares no legacy warehouse tables/);
  });

  test("the report asked over the socket is posted by the kernel and closes the move's gate", async () => {
    open = await importedWorld();
    const sock = join(mkdtempSync(join(tmpdir(), "ctl-")), "cutover.sock");
    stop = serveCutover(sock, control(open)).stop;
    const gate = () => open!.q("select status from core.tasks where title = 'The move to the new core is finishing'");
    expect(await gate()).toEqual([{ status: "open" }]);
    expect((await askKernel(sock, "/report", {})) as { text: string }).toMatchObject({ text: expect.stringContaining("The move to the new core is done") });
    expect(await gate()).toEqual([{ status: "done" }]);
    await askKernel(sock, "/report", {});
    expect(await open.q("select count(*)::int as n from events.log where source = 'import' and source_id = 'report'")).toEqual([{ n: 1 }]);
  });

  test("a stage refuses a vault that is not a copy inside the new vault, and a staged copy of another release", async () => {
    open = await importedWorld();
    const legacyOwn = mkdtempSync(join(tmpdir(), "legacy-own-vault-"));
    const req = { stage: "tail" as const, from: open.src.root, warehouseUrl: open.src.warehouseUrl, pcSchema: "cutover_pc", legacyVault: legacyOwn };
    await expect(runStage(control(open), req)).rejects.toThrow("is not the new vault's cutover-legacy folder");
    mkdirSync(join(vaultDir, "connections"), { recursive: true });
    await expect(runStage(control(open), { ...req, legacyVault: join(vaultDir, "connections") })).rejects.toThrow("is not the new vault's cutover-legacy folder");
    expect(existsSync(join(vaultDir, "connections"))).toBe(true);
    expect(existsSync(legacyOwn)).toBe(true);
    await expect(runStage({ ...control(open), release: { sha: "0".repeat(40) } }, { ...req, stage: "final", legacyVault: undefined })).rejects.toThrow(`legacy runs an unnamed release at ${LEGACY_SHA}`);
  });

  test("accounts go live once, the report is posted once, and a failed sign-in is named to the owner", async () => {
    open = await importedWorld();
    expect(await open.q("select live from core.source_accounts")).not.toContainEqual({ live: true });
    expect(await accountsLive(open.owner)).toBeGreaterThan(0);
    expect(await accountsLive(open.owner)).toBe(0);
    expect(await open.q("select distinct live from core.source_accounts")).toEqual([{ live: true }]);
    await postReport(open.owner);
    await postReport(open.owner);
    expect(await open.q("select count(*)::int as n from events.log where source = 'import' and source_id = 'report'")).toEqual([{ n: 1 }]);
    expect(await signinCheck({ ...control(open, { failing: "chat" }) })).toEqual([{ connection: "chat", problem: "token revoked" }]);
    const [told] = await open.q("select body from events.log where source = 'import' and source_id = 'signin-check'");
    expect(told?.body).toMatchObject({ kind: "alert", text: expect.stringContaining("chat") });
  });

  test("a connection whose main account legacy itself had signed out is not asked again, and is named to connect again", async () => {
    open = await importedWorld();
    const [main] = await open.q("select connection, account from core.connection_accounts where is_default limit 1");
    expect(main).toBeDefined();
    const ws = (await open.q("select id from core.workspaces"))[0].id;
    await open.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'connection', $2, 'legacy itself had it signed out (expired): carried as it was; connect it again', 'tail')", [ws, `${main.connection}/${main.account}`]);
    const asked: string[] = [];
    const base = control(open);
    const deps = { ...base, signin: { ...base.signin, serves: () => true, check: async (c: string) => (asked.push(c), { ok: true as const }) } };
    expect((await signinCheck(deps)).map((f) => f.connection)).toEqual([main.connection]);
    expect(asked).not.toContain(main.connection);
    expect((await open.q("select status from core.connections where name = $1", [main.connection]))[0].status).toBe("needs_connect");
    // The owner connected it again since the report named it: it is the owner's sign-in now, checked like any other.
    await open.q("update core.connection_accounts set connected_at = now() + interval '1 second' where connection = $1 and account = $2", [main.connection, main.account]);
    expect((await signinCheck(deps)).map((f) => f.connection)).toEqual([]);
    expect(asked).toContain(main.connection);
  });

  test("a connection this install never connected is not checked or named", async () => {
    open = await importedWorld();
    const i = open;
    const [mod] = await i.q("select module from core.connections limit 1");
    await i.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'never_had', $2, '{}', 'needs_connect')", [i.w.ws, mod.module]);
    const asked: string[] = [];
    const base = control(i);
    const deps = { ...base, signin: { ...base.signin, serves: () => true, check: async (c: string) => (asked.push(c), { ok: false as const, problem: "not connected", fix: "connect" }) } };
    const failed = await signinCheck(deps);
    expect(asked).not.toContain("never_had");
    expect(failed.map((f) => f.connection)).not.toContain("never_had");
  });

  test("a model provider whose key the cutover carried reads connected once its own check passes, so the model is ready", async () => {
    open = await importedWorld();
    const i = open;
    // The provider row as a held install has it: the key carried into the vault, the connection never checked.
    await seedProviders(i.w.core.store, i.w.ws);
    i.vault.put("openrouter_key", "sk-or-carried");
    const settings = createSettings(i.w.core.store, NO_MODULES);
    const signin = providerSignin({ store: i.w.core.store, report: statusWriter(i.w.core.store), credentials: { secret: (n) => i.vault.get(n), saveSecret: (n, v) => i.vault.put(n, v) }, now: () => Date.now(), log: () => undefined, keys: { openrouter: { secret: "openrouter_key", check: async (k) => (k === "sk-or-carried" ? true : { kind: "auth" as const, message: "no" }) } } });
    const providers = {
      ids: PROVIDER_CONNECTIONS.filter((p) => p === "openrouter"),
      test: async (id: string) => {
        const r = await signin.test(i.w.ws, "openrouter");
        return "kind" in r ? { ok: false as const, problem: r.why } : { ok: true as const };
      },
    };
    const port = connectionStatusPort(i.w.core.store, settings);
    expect((await port.facts(i.w.ws)).model.ready).toBe(false);
    expect(await signinCheck({ ...control(i), providers })).toEqual([]);
    expect((await port.facts(i.w.ws)).model.ready).toBe(true);
    // A connected provider is not checked again (the owner's own save checked it).
    i.vault.put("openrouter_key", "sk-or-revoked");
    expect(await signinCheck({ ...control(i), providers })).toEqual([]);
    expect((await port.facts(i.w.ws)).model.ready).toBe(true);
    // A carried key the provider refuses is named, and the connection stays signed out.
    await i.q("update core.connections set status = 'needs_connect' where name = 'openrouter'");
    expect((await signinCheck({ ...control(i), providers })).map((f) => f.connection)).toEqual(["openrouter"]);
    expect((await port.facts(i.w.ws)).model.ready).toBe(false);
  });

  test("a connection to its module's own service is asked again until that service has started, and named only if it never answers", async () => {
    open = await importedWorld();
    const base = control(open);
    let calls = 0;
    // Its server starts after the core opens: the first two checks find nothing listening.
    const late = { ...base, signin: { serves: () => true, ownService: (c: string) => c === "chat", check: async (c: string) => (c === "chat" && ++calls < 3 ? { ok: false as const, problem: "connection refused", fix: "reconnect" } : { ok: true as const }) } };
    expect(await signinCheck(late, { ownWaitMs: 5_000, pollMs: 10 })).toEqual([]);
    expect(calls).toBe(3);
    const never = { ...base, signin: { ...late.signin, check: async () => ({ ok: false as const, problem: "connection refused", fix: "reconnect" }) } };
    expect((await signinCheck(never, { ownWaitMs: 50, pollMs: 10 })).map((f) => f.connection)).toContain("chat");
  });

  test("a waiting adapter is asked again, while a definite sign-out is recorded without polling", async () => {
    open = await importedWorld();
    const base = control(open);
    let calls = 0;
    const waiting = {
      ...base,
      signin: {
        ...base.signin,
        serves: () => true,
        ownService: () => false,
        check: async (c: string) => {
          if (c !== "chat") return { ok: true as const };
          calls++;
          return calls < 3 ? { ok: false as const, waiting: true as const, problem: "reconnecting", fix: "wait" } : { ok: true as const };
        },
      },
    };
    expect(await signinCheck(waiting, { ownWaitMs: 5_000, pollMs: 10 })).toEqual([]);
    expect(calls).toBe(3);

    calls = 0;
    const signedOut = {
      ...base,
      signin: {
        ...base.signin,
        serves: () => true,
        ownService: () => false,
        check: async (c: string) => {
          if (c !== "chat") return { ok: true as const };
          calls++;
          return { ok: false as const, problem: "not signed in", fix: "connect" };
        },
      },
    };
    expect((await signinCheck(signedOut, { ownWaitMs: 5_000, pollMs: 10 })).map((f) => f.connection)).toContain("chat");
    expect(calls).toBe(1);
  });

  test("a connection still reconnecting at the wait's end is reported as unverified, not signed out", async () => {
    open = await importedWorld();
    const base = control(open);
    let calls = 0;
    const still = {
      ...base,
      signin: {
        ...base.signin,
        serves: () => true,
        ownService: () => false,
        check: async (c: string) => {
          if (c !== "chat") return { ok: true as const };
          calls++;
          return { ok: false as const, waiting: true as const, problem: "chat's adapter is reconnecting", fix: "wait" };
        },
      },
    };
    expect(await signinCheck(still, { ownWaitMs: 50, pollMs: 10 })).toEqual([{ connection: "chat", problem: "chat's adapter is reconnecting", waiting: true }]);
    expect(calls).toBeGreaterThan(1);
    const [told] = await open.q("select body from events.log where source = 'import' and source_id = 'signin-check'");
    const notice = String((told?.body as { text?: string })?.text ?? "");
    expect(notice).toContain("could not be verified");
    expect(notice).toContain("chat's adapter is reconnecting");
    expect(notice).not.toContain("need connecting again");
  });
});
