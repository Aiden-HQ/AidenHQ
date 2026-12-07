import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archiveLegacy, postReport, runStage, storeCensus, type ControlDeps } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { CONN, importedWorld, KERNEL, LEGACY_SHA, type Imported } from "../cutover-world.ts";

// Legacy data no official module owns (a local module's store, a table the map does not name in a store it does) is never a
// reason to stop the cutover: it is copied untouched into the archive, listed in the report, and reported once by the chief of staff.

setDefaultTimeout(60_000);

const RELAY = "data/modules/relay/relay/relay.sqlite";
let mini: LegacyMini | undefined;
let open: Imported | undefined;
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
  k.exec("create table brand_new (id text, up text generated always as (upper(id)) virtual); insert into brand_new (id) values ('b1')");
  k.close();
  chmodSync(join(root, KERNEL), 0o600);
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
    expect(kept.prepare("select id, up from brand_new").all()).toEqual([{ id: "b1", up: "B1" }]);
    kept.close();
    expect(statSync(join(to, KERNEL)).mode & 0o777).toBe(0o600);
    expect(items.every((i) => i.size > 0)).toBe(true);
    // A repeat converges on the same archive.
    expect(archiveLegacy(mini.root, to)).toEqual(items);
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
    const body = String(tasks[0]?.body);
    expect(body).toContain("`legacy-archive/local-modules/relay/data`");
    expect(body).toContain("module relay");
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
