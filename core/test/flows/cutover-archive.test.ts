import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archiveLegacy, postReport, runStage, stageCopy, storeCensus, verifyImport, type ControlDeps } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { CONN, dropImportedTemplate, importedWorld, KERNEL, LEGACY_SHA, type Imported } from "../cutover-world.ts";

// Legacy data no official module owns (a local module's store, a table the map does not name in a store it does) is never a
// reason to stop the cutover: it is copied untouched into the archive, listed in the report, and reported once by the chief of staff.

setDefaultTimeout(60_000);

const RELAY = "data/modules/relay/relay/relay.sqlite";
let mini: LegacyMini | undefined;
let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  mini?.close();
  mini = undefined;
  await open?.close();
  open = undefined;
});

/** A local module `relay` with its own store (and a write-ahead log), and a table the map does not name in the kernel's store. */
function withUnknowns(root: string) {
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "config/modules.json"), JSON.stringify([{ name: "relay", tier: "local", enabled: true }, { name: "intake", tier: "official", enabled: true }]));
  mkdirSync(join(root, "data/modules/relay/relay"), { recursive: true });
  const db = new DatabaseSync(join(root, RELAY));
  db.exec("create table hops (id text); insert into hops values ('h1')");
  db.close();
  writeFileSync(join(root, `${RELAY}-wal`), "");
  writeFileSync(join(root, "data/modules/relay/relay/notes.txt"), "kept as it is");
  chmodSync(join(root, RELAY), 0o640);
  // A third-party module's folder, whatever its files.
  mkdirSync(join(root, "data/modules/vendor/blobs"), { recursive: true });
  writeFileSync(join(root, "data/modules/vendor/blobs/a.bin"), "opaque");
  const k = new DatabaseSync(join(root, KERNEL));
  // Rows with a gap in their rowids (one deleted), which the archive keeps.
  k.exec("create table brand_new (id text, up text generated always as (upper(id)) virtual); insert into brand_new (id) values ('b0'), ('b1'); delete from brand_new where id = 'b0'");
  k.close();
  chmodSync(join(root, KERNEL), 0o600);
  // Legacy Caddy's own state on a public install: the new core's Caddy gets its own, so it is no one's to archive.
  mkdirSync(join(root, "data/caddy/caddy"), { recursive: true });
  writeFileSync(join(root, "data/caddy/caddy/last_clean.json"), "{}");
}

describe("the legacy archive", () => {
  test("the census refuses neither a local module's store nor an unknown table, and the archive keeps both untouched", () => {
    mini = buildLegacyMini({ stores: [KERNEL] });
    withUnknowns(mini.root);
    const c = storeCensus(mini.root);
    expect(c.unclassified).toEqual([]);
    expect(c.archive).toEqual([{ rel: KERNEL, tables: ["brand_new"] }, { rel: "data/modules/relay/", local: true }, { rel: "data/modules/vendor/" }]);
    const to = mkdtempSync(join(tmpdir(), "legacy-archive-"));
    const items = archiveLegacy(mini.root, to);
    expect(items.map((i) => [i.path, i.from, i.module])).toEqual([
      [KERNEL, KERNEL, null],
      ["local-modules/relay/data", "data/modules/relay/", "relay"],
      ["data/modules/vendor", "data/modules/vendor/", "vendor"],
    ]);
    expect(readFileSync(join(to, "data/modules/vendor/blobs/a.bin"), "utf8")).toBe("opaque");
    // The local module's folder whole, every file as it was, with its mode.
    const relay = join(to, "local-modules/relay/data/relay/relay.sqlite");
    expect(readFileSync(relay)).toEqual(readFileSync(join(mini.root, RELAY)));
    expect(statSync(relay).mode & 0o777).toBe(0o640);
    expect(existsSync(`${relay}-wal`)).toBe(true);
    expect(readFileSync(join(to, "local-modules/relay/data/relay/notes.txt"), "utf8")).toBe("kept as it is");
    // Only the unknown table, in a store of its own with the legacy store's mode.
    const kept = new DatabaseSync(join(to, KERNEL), { readOnly: true });
    expect(kept.prepare("select name from sqlite_master where type = 'table'").all()).toEqual([{ name: "brand_new" }]);
    expect(kept.prepare("select rowid, id, up from brand_new").all()).toEqual([{ rowid: 2, id: "b1", up: "B1" }]);
    kept.close();
    expect(statSync(join(to, KERNEL)).mode & 0o777).toBe(0o600);
    expect(items.every((i) => i.size > 0)).toBe(true);
    // A repeat converges on the same archive.
    expect(archiveLegacy(mini.root, to)).toEqual(items);
    // An archive inside the legacy root (or holding it) is refused before anything is touched.
    expect(() => archiveLegacy(mini!.root, join(mini!.root, "data/archive"))).toThrow("overlaps the legacy root");
    expect(() => archiveLegacy(mini!.root, mini!.root)).toThrow("overlaps the legacy root");
  });

  test("a table a snapshot cannot take apart keeps its whole store, and a column named like the rowid alias copies as itself", () => {
    mini = buildLegacyMini({ stores: [KERNEL] });
    const k = new DatabaseSync(join(mini.root, KERNEL));
    k.exec("create virtual table notes_fts using fts5(body); insert into notes_fts values ('n1')");
    k.close();
    const to = mkdtempSync(join(tmpdir(), "legacy-archive-"));
    const [item] = archiveLegacy(mini.root, to);
    expect(item).toMatchObject({ path: KERNEL, from: KERNEL });
    expect(item?.tables).toBeUndefined();
    expect(readFileSync(join(to, KERNEL))).toEqual(readFileSync(join(mini.root, KERNEL)));
    const odd = new DatabaseSync(join(mini.root, KERNEL));
    odd.exec("drop table notes_fts; create table odd (__aidenhq_rowid text not null); insert into odd values ('kept')");
    odd.close();
    archiveLegacy(mini.root, to);
    const kept = new DatabaseSync(join(to, KERNEL), { readOnly: true });
    expect(kept.prepare("select rowid, __aidenhq_rowid from odd").all()).toEqual([{ rowid: 1, __aidenhq_rowid: "kept" }]);
    kept.close();
  });

  test("a module folder that is a link is kept as the link, a .sqlite3 store is archived, and the stage copy never enters an unowned folder", async () => {
    mini = buildLegacyMini({ stores: [KERNEL] });
    const elsewhere = mkdtempSync(join(tmpdir(), "vendor-data-"));
    writeFileSync(join(elsewhere, "x.json"), "{}");
    mkdirSync(join(mini.root, "data/modules"), { recursive: true });
    symlinkSync(elsewhere, join(mini.root, "data/modules/linked"));
    mkdirSync(join(mini.root, "data/custom"), { recursive: true });
    const db = new DatabaseSync(join(mini.root, "data/custom/history.sqlite3"));
    db.exec("create table h (x)");
    db.close();
    // A folder legacy's user cannot read (a module service's own) does not stop the stage copy.
    mkdirSync(join(mini.root, "data/modules/vendor/private"), { recursive: true });
    writeFileSync(join(mini.root, "data/modules/vendor/private/v.db"), "");
    chmodSync(join(mini.root, "data/modules/vendor/private"), 0o000);
    try {
      expect(storeCensus(mini.root).archive.map((a) => a.rel)).toEqual(["data/custom/history.sqlite3", "data/modules/linked/", "data/modules/vendor/"]);
      const staged = mkdtempSync(join(tmpdir(), "staged-"));
      await stageCopy({ from: mini.root, to: staged, now: new Date() });
      expect(existsSync(join(staged, "data/modules/vendor"))).toBe(false);
    } finally {
      chmodSync(join(mini.root, "data/modules/vendor/private"), 0o700);
    }
    // The archive itself runs as root; here, as a user who can read the folder.
    const to = mkdtempSync(join(tmpdir(), "legacy-archive-"));
    archiveLegacy(mini.root, to);
    expect(lstatSync(join(to, "data/modules/linked")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(to, "data/custom/history.sqlite3"))).toBe(true);
    expect(existsSync(join(to, "data/modules/vendor/private/v.db"))).toBe(true);
  });

  test("the tail lists each archived item, the report has a section of its own, and the chief of staff gets exactly one task", async () => {
    open = await importedWorld();
    withUnknowns(open.mini.root);
    const to = mkdtempSync(join(tmpdir(), "legacy-archive-"));
    const file = join(mkdtempSync(join(tmpdir(), "archived-")), "archived.json");
    writeFileSync(file, JSON.stringify({ archived: archiveLegacy(open.mini.root, to) }));
    const vaultDir = mkdtempSync(join(tmpdir(), "core-vault-"));
    const connections = join(mkdtempSync(join(tmpdir(), "conn-")), "connections.json");
    writeFileSync(connections, JSON.stringify(open.deps.connections));
    const deps: ControlDeps = {
      vaultDir, release: { sha: LEGACY_SHA },
      ws: open.w.ws, store: open.w.core.store, owner: open.owner, settings: createSettings(open.w.core.store, NO_MODULES), writes: open.w.core.writes, modules: open.deps.modules, vault: open.vault,
      work: { engine: open.w.core.engine, now: () => new Date(), attests: (c) => c === CONN },
      isOpen: () => false,
      credentials: open.deps.credentials,
      signin: { serves: () => true, ownService: () => false, check: async () => ({ ok: true as const }) },
      now: () => new Date(),
    };
    const tail = async () => {
      const legacyVault = join(vaultDir, "cutover-legacy");
      cpSync(open!.deps.legacyVault, legacyVault, { recursive: true });
      return runStage(deps, { stage: "tail", from: open!.src.root, warehouseUrl: open!.src.warehouseUrl, pcSchema: "cutover_pc", runnerLogs: open!.deps.logs, connections, legacyVault, archived: file });
    };
    const out = await tail();
    expect(out.listed.filter((l) => l.kind === "archive")).toEqual([
      { kind: "archive", ref: `legacy-archive/${KERNEL}`, why: expect.stringContaining("tables brand_new of data/kernel/kernel.db") },
      { kind: "archive", ref: "legacy-archive/data/modules/vendor", why: expect.stringContaining("probably module vendor") },
      { kind: "archive", ref: "legacy-archive/local-modules/relay/data", why: expect.stringContaining("probably module relay") },
    ]);
    await tail();
    const tasks = await open.q("select t.title, t.body, a.key from core.tasks t join core.agents a on a.id = t.assignee_agent_id where t.title like 'Report legacy data%'");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ key: "chief-of-staff" });
    // The task is the import's own: its filing, its input and its queued turn are no history of their own.
    expect((await verifyImport(open.owner, open.src, { vault: open.vault })).checks.find((c) => c.name === "history")).toEqual({ name: "history", ok: true, stop: false, detail: "ok" });
    const body = String(tasks[0]?.body);
    expect(body).toContain("tables `brand_new`");
    // Module folders no official module owns are the owner's own: the product issue counts them, without their names.
    expect(body).toContain("2 module folder(s) no official module owns");
    expect(body).not.toContain("relay");
    expect(body).not.toContain("vendor");
    expect(body).toContain(`Legacy product sha: ${LEGACY_SHA}`);
    expect(body).toContain("github_product_issue");
    // Paths, sizes and modules only: nothing of what the stores hold.
    expect(body).not.toContain("h1");
    expect(body).not.toContain("b1");
    const text = await postReport(open.owner);
    expect(text).toContain("3 items of legacy data no official module owns were kept untouched");
    expect(text).toContain("legacy-archive/local-modules/relay/data");
  });
});
