import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appsPlan, importLegacy, instanceManifests, legacyApps, manifestApps, planLine, verifyImport } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { importedWorld, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

// Legacy's apps carried: each app's shared host, secrets and volume, and the plan the dry run lists. Synthetic secrets only,
// each holding a sentinel that must never surface in the report, the id map or the console.

const SECRET = "SENTINEL-app-secret";
const write = (path: string, text: string) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text));

describe("the apps plan", () => {
  const declared = new Map([
    ["notes", { module: "notes", stateful: true, database: true, secrets: ["API_KEY", "DATABASE_URL", "NEW_KEY"] }],
    ["board", { module: "kit", stateful: false, database: false, secrets: [] }],
  ]);
  const plans = appsPlan(
    declared,
    { names: ["board", "gone", "notes"], shares: { notes: { host: "notes.example.test", aud: "aud-1", default_role: "member" }, board: { host: "Not A Host" } }, panels: ["board"], roles: { notes: 3, gone: 1 } },
    {
      secrets: ["notes/API_KEY", "notes/DATABASE_URL", "notes/OLD_KEY", "notes/AIDENHQ_APP_TOKEN", "gone/X"],
      volumes: [
        { app: "notes", name: "app-notes_data", kind: "volume", target: "/var/lib/notes" },
        { app: "board", name: "app-board_cache", kind: "volume", target: "/cache" },
        { app: "gone", name: "app-gone_data", kind: "volume", target: "/data" },
      ],
    },
  );
  const by = (app: string) => plans.find((p) => p.app === app)!;

  test("every legacy app is listed, with what carries and why the rest does not", () => {
    expect(plans.map((p) => p.app)).toEqual(["board", "gone", "notes"]);
    expect(by("notes")).toMatchObject({ module: "notes", share: { host: "notes.example.test", aud: "aud-1", default_role: "member" }, secrets: ["API_KEY"], copy: { name: "app-notes_data", kind: "volume" } });
    expect(by("notes").not).toEqual([
      "secret AIDENHQ_APP_TOKEN: the platform's own, made again when the app starts",
      "secret DATABASE_URL: the new core gives the app its own database login",
      "secret OLD_KEY: the app no longer declares it",
      "secret NEW_KEY: legacy kept no value, so set it on the app's page before it deploys",
    ]);
    expect(planLine(by("notes"))).toBe(
      "notes (module notes): carries shared at notes.example.test with its audience tag, default role member unless set on its Access list; 3 people's roles (the apps platform's import); secrets API_KEY; its volume app-notes_data (at /var/lib/notes) into the app's /data. Not carried: secret AIDENHQ_APP_TOKEN: the platform's own, made again when the app starts; secret DATABASE_URL: the new core gives the app its own database login; secret OLD_KEY: the app no longer declares it; secret NEW_KEY: legacy kept no value, so set it on the app's page before it deploys",
    );
    // An app that keeps no volume now copies none; a bad host and a panel pin are named.
    expect(by("board")).toMatchObject({ share: null, copy: null });
    expect(by("board").not).toEqual(["shared host Not A Host: not an address the gate serves", "its panel pin: the new Board lists every app on its apps page", "volume app-board_cache: the app keeps no /data volume now, so it stays on the host as legacy left it"]);
    // An app the new core does not declare does not start, and nothing of it is carried.
    expect(by("gone")).toMatchObject({ module: null, share: null, secrets: [], copy: null });
    expect(by("gone").not).toEqual(["no enabled module of the new core declares this app, so it does not start: 1 secret, its volume (kept on the host), its roles not carried"]);
  });

  test("two volumes for one app are not guessed at", () => {
    const [p] = appsPlan(declared, { names: ["notes"], shares: {}, panels: [], roles: {} }, { secrets: [], volumes: [{ app: "notes", name: "a", kind: "volume", target: "/a" }, { app: "notes", name: "b", kind: "volume", target: "/b" }] });
    expect(p?.copy).toBeNull();
    expect(p?.not).toContain("volumes a, b: the app has one /data volume now, so they stay on the host as legacy left them");
  });
});

test("legacy's apps are read from its instance checkout and stores; the instance's own modules declare theirs", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-apps-"));
  write(join(root, ".env"), "AIDENHQ_INSTANCE_DIR=instance\n");
  write(join(root, "instance/instance.yaml"), "apps:\n  notes: { share: { host: notes.example.test, aud: aud-1, default_role: member }, panel: Notes }\n  quiet: {}\n");
  write(join(root, "instance/apps.yaml"), "apps:\n  - name: legacy-only\n");
  write(join(root, "instance/modules/notes/manifest.yaml"), "protocol: 2\nname: notes\ntitle: Notes\ndescription: test\napps:\n  - { name: notes, owner: app-maintainer, description: Notes, stateful: true, secrets: [API_KEY] }\n");
  // A legacy module folder (no manifest.yaml) is not read.
  write(join(root, "instance/modules/old/module.yaml"), "apps: []\n");
  mkdirSync(join(root, "data/kernel/auth"), { recursive: true });
  const db = new DatabaseSync(join(root, "data/kernel/auth/auth.db"));
  db.exec("create table app_roles (app text, email text, role text); insert into app_roles values ('notes', 'a@x.test', 'member'), ('notes', 'b@x.test', 'editor'), ('roles-only', 'c@x.test', 'member'); create table app_defaults (app text, role text); insert into app_defaults values ('defaulted', 'member')");
  db.close();
  expect(legacyApps(root)).toEqual({
    names: ["defaulted", "legacy-only", "notes", "quiet", "roles-only"],
    shares: { notes: { host: "notes.example.test", aud: "aud-1", default_role: "member" } },
    panels: ["notes"],
    roles: { notes: 2, "roles-only": 1 },
  });
  const local = instanceManifests(root);
  expect(local.map((m) => m.name)).toEqual(["notes"]);
  expect(manifestApps(local).get("notes")).toEqual({ module: "notes", stateful: true, database: false, secrets: ["API_KEY"] });
});

let open: Imported | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function carry() {
  open = await importedWorld();
  const i = open;
  write(join(i.src.root, ".env"), "AIDENHQ_INSTANCE_DIR=instance\n");
  write(join(i.src.root, "instance/instance.yaml"), "apps:\n  notes: { share: { host: notes.example.test, aud: aud-1, default_role: member } }\n  dash: { share: { host: dash.example.test, default_role: member } }\n  gone: { share: { host: gone.example.test } }\n");
  // The new core's loaded apps: notes keeps a volume and declares two secrets; dash's own Access-list default was imported first.
  await i.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'notes', 'local', 'd', 'loaded'), ($1, 'kit', 'official', 'd', 'loaded') on conflict do nothing", [i.w.ws]);
  await i.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, 'notes', 'notes', 'app-maintainer', $2), ($1, 'dash', 'kit', 'app-maintainer', '{}')", [i.w.ws, JSON.stringify({ stateful: true, database: "warehouse", secrets: ["API_KEY", "DATABASE_URL", "NEW_KEY"] })]);
  await i.q("insert into core.app_access (workspace_id, app, default_role) values ($1, 'dash', 'blocked')", [i.w.ws]);
  const vault = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  write(join(vault, "apps/notes/API_KEY"), `key-${SECRET}`);
  write(join(vault, "apps/notes/DATABASE_URL"), `postgres://u:${SECRET}@old/db`);
  write(join(vault, "apps/gone/TOKEN"), `gone-${SECRET}`);
  const appHost = { secrets: [], volumes: [{ app: "notes", name: "app-notes_data", kind: "volume" as const, target: "/data" }] };
  const run = () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["apps"], legacyVault: vault, vault: i.vault, appHost });
  return { i, run };
}

describe("carrying legacy's apps", () => {
  test("each declared app gets its shared host and its secrets, the rest is named, and a retry changes nothing", async () => {
    const logged = spyOn(console, "error");
    const { i, run } = await carry();
    await run();
    // A new row takes legacy's share whole; a row the import already made keeps its own default and gets the host.
    expect(await i.q("select app, host, aud, default_role from core.app_access where workspace_id = $1 order by app", [i.w.ws])).toEqual([
      { app: "dash", host: "dash.example.test", aud: null, default_role: "blocked" },
      { app: "notes", host: "notes.example.test", aud: "aud-1", default_role: "member" },
    ]);
    expect(i.vault.get("apps/notes/API_KEY")).toBe(`key-${SECRET}`);
    // The app's own database login is the new core's; an undeclared app's secrets go nowhere.
    expect(i.vault.get("apps/notes/DATABASE_URL")).toBeUndefined();
    expect(i.vault.get("apps/gone/TOKEN")).toBeUndefined();
    const report = await i.q("select ref, why from cutover.report where kind = 'app' order by ref");
    expect(report.map((r) => r.ref)).toEqual(["dash", "gone", "notes"]);
    expect(String(report.find((r) => r.ref === "notes")?.why)).toContain("its volume app-notes_data (at /data) into the app's /data");
    expect(String(report.find((r) => r.ref === "notes")?.why)).toContain("secret NEW_KEY: legacy kept no value");
    expect(String(report.find((r) => r.ref === "gone")?.why)).toContain("does not start");
    // Verify finds what was carried.
    const check = async () => (await verifyImport(i.owner, i.src, { vault: i.vault })).checks.find((c) => c.name === "apps");
    expect(await check()).toEqual({ name: "apps", ok: true, detail: "ok" });
    const before = [...i.vault.all.entries()].sort();
    await run();
    expect([...i.vault.all.entries()].sort()).toEqual(before);
    // No value surfaces in the report, the id map or the console.
    const rows = JSON.stringify(await i.q("select * from cutover.report union all select workspace_id, kind, legacy_id, new_id, 'tail', at from cutover.idmap"));
    expect(rows).not.toContain(SECRET);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
    // A carried secret the vault lost, or a host the gate's row no longer names, fails verification.
    i.vault.remove("apps/notes/API_KEY");
    await i.q("update core.app_access set host = null where app = 'dash'");
    const failed = await check();
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain("apps/notes/API_KEY: carried, and the new vault does not hold it");
    expect(failed?.detail).toContain("dash: shared at dash.example.test in legacy, and the gate's row names no host");
  });

  test("a host another app holds on the new core is named, not taken", async () => {
    const { i, run } = await carry();
    await i.q("insert into core.app_access (workspace_id, app, host) values ($1, 'notes', 'dash.example.test') on conflict (workspace_id, app) do update set host = excluded.host", [i.w.ws]);
    await run();
    expect(String((await i.q("select why from cutover.report where kind = 'app' and ref = 'notes'"))[0]?.why)).toContain("shared host notes.example.test: kept, the new core already shares the app at dash.example.test");
    expect(String((await i.q("select why from cutover.report where kind = 'app' and ref = 'dash'"))[0]?.why)).toContain("shared host dash.example.test: another app of the new core is shared there");
    expect((await verifyImport(i.owner, i.src, { vault: i.vault })).checks.find((c) => c.name === "apps")).toEqual({ name: "apps", ok: true, detail: "ok" });
  });
});
