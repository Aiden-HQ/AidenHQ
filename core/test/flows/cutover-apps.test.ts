import { afterAll, afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appsPlan, importLegacy, legacyApps, manifestApps, planLine, verifyImport } from "../../src/cutover/index.ts";
import { manifestOf } from "../cutover-credentials.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { AUTH, dropImportedTemplate, importedWorld, type Imported } from "../cutover-world.ts";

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
    {
      names: ["board", "gone", "notes"],
      shares: { notes: { host: "notes.example.test", aud: "aud-1", default_role: "blocked" }, board: { host: "Not A Host" } },
      panels: ["board"],
      roles: { notes: 3, gone: 1 },
      // Legacy's gate enforced `member` for notes (its own Access-list default), whatever the registry said.
      gate: { notes: { default: "member", roles: {} } },
    },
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
    expect(by("notes")).toMatchObject({ module: "notes", share: { host: "notes.example.test", aud: "aud-1", default_role: "member" }, roles: 3, secrets: ["API_KEY"], copy: { name: "app-notes_data", kind: "volume", target: "/var/lib/notes" } });
    expect(planLine(by("notes"))).toBe(
      "notes (module notes): carries shared at notes.example.test with its audience tag, default role member; 3 people's roles; secrets API_KEY; its volume app-notes_data (at /var/lib/notes) into the app's /data; its compose volume app-notes_data in place (its compose file mounts it again). Not carried: secret AIDENHQ_APP_TOKEN: the platform's own, made again when the app starts; secret DATABASE_URL: the new core gives the app its own database login; secret OLD_KEY: the app no longer declares it; secret NEW_KEY: legacy kept no value, so set it on the app's page before it deploys",
    );
    // A stateless app copies nothing into /data: its compose volume is mounted again where it is; a bad host and a panel pin are named.
    expect(by("board")).toMatchObject({ share: null, copy: null, kept: ["app-board_cache"] });
    expect(by("board").not).toEqual(["shared host Not A Host: not an address the gate serves", "its panel pin: the new Board lists every app on its apps page"]);
    // An app the new core does not declare does not start, and nothing of it is carried.
    expect(by("gone")).toMatchObject({ module: null, share: null, secrets: [], copy: null });
    expect(by("gone").not).toEqual(["no enabled module of the new core declares this app, so it does not start: 1 secret, its volume (kept on the host), its roles not carried"]);
  });

  test("an app legacy ran on another Docker host is named: its volume is out of reach", () => {
    const [p] = appsPlan(declared, { names: ["notes"], shares: {}, panels: [], roles: {}, gate: {}, remote: { notes: "edge-box" } }, { secrets: [], volumes: [] });
    expect(p?.not).toContain("its volumes: legacy ran it on the Docker host edge-box, which the cutover does not reach, so copy its data into the app's /data by hand");
  });

  test("two volumes for one app are not guessed at", () => {
    const [p] = appsPlan(declared, { names: ["notes"], shares: {}, panels: [], roles: {}, gate: {} }, { secrets: [], volumes: [{ app: "notes", name: "a", kind: "volume", target: "/a" }, { app: "notes", name: "b", kind: "volume", target: "/b" }] });
    expect(p?.copy).toBeNull();
    expect(p?.not).toContain("volumes a, b: the app has one /data volume now, so they stay on the host as legacy left them");
  });
});

test("legacy's apps are read from the registry its platform served, its gate's account map and its stores", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-apps-"));
  write(join(root, "config/apps.modules.yaml"), "apps:\n  - name: notes\n    share: { host: notes.example.test, aud: aud-1, default_role: member }\n    panel: Notes\n  - name: quiet\n");
  write(join(root, "data/gate/accounts.json"), JSON.stringify({ accounts: [], apps: { notes: { default: "member", roles: { "B@x.test": "blocked" } } } }));
  mkdirSync(join(root, "data/kernel/auth"), { recursive: true });
  const db = new DatabaseSync(join(root, "data/kernel/auth/auth.db"));
  db.exec("create table app_roles (app text, email text, role text); insert into app_roles values ('notes', 'a@x.test', 'member'), ('notes', 'b@x.test', 'editor'), ('roles-only', 'c@x.test', 'member'); create table app_defaults (app text, role text); insert into app_defaults values ('defaulted', 'member')");
  db.close();
  expect(legacyApps(root)).toEqual({
    names: ["defaulted", "notes", "quiet", "roles-only"],
    shares: { notes: { host: "notes.example.test", aud: "aud-1", default_role: "member" } },
    panels: ["notes"],
    roles: { notes: 2, "roles-only": 1 },
    gate: { notes: { default: "member", roles: { "B@x.test": "blocked" } } },
    stored: { notes: { "a@x.test": "member", "b@x.test": "editor" }, "roles-only": { "c@x.test": "member" } },
    remote: {},
  });
  const m = manifestOf("protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: notes\ntitle: Notes\ndescription: test\napps:\n  - { name: notes, owner: app-maintainer, description: Notes, stateful: true, secrets: [API_KEY] }\n");
  expect(manifestApps([m]).get("notes")).toEqual({ module: "notes", stateful: true, database: false, secrets: ["API_KEY"] });
});

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function carry() {
  open = await importedWorld();
  const i = open;
  write(join(i.src.root, "config/apps.modules.yaml"), "apps:\n  - { name: notes, share: { host: notes.example.test, aud: aud-1, default_role: member } }\n  - { name: dash, share: { host: dash.example.test, default_role: member } }\n  - { name: gone, share: { host: gone.example.test } }\n");
  // Legacy's gate: dash's Access-list default was blocked, and a role notes no longer declares was enforced as blocked.
  write(join(i.src.root, "data/gate/accounts.json"), JSON.stringify({ accounts: [], apps: { dash: { default: "blocked", roles: {} }, notes: { default: "member", roles: { "Old@x.test": "blocked", "set@x.test": "blocked" } } } }));
  // The new core's loaded apps: notes keeps a volume and declares two secrets; dash's own Access-list default was imported first.
  await i.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'notes', 'local', 'd', 'loaded'), ($1, 'kit', 'official', 'd', 'loaded') on conflict do nothing", [i.w.ws]);
  await i.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, 'notes', 'notes', 'app-maintainer', $2), ($1, 'dash', 'kit', 'app-maintainer', '{}')", [i.w.ws, JSON.stringify({ stateful: true, database: "warehouse", secrets: ["API_KEY", "DATABASE_URL", "NEW_KEY"] })]);
  await i.q("insert into core.app_access (workspace_id, app, default_role) values ($1, 'dash', 'blocked')", [i.w.ws]);
  // What the apps platform's import wrote from legacy's role rows: the retired custom role as it was stored.
  await i.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'notes', 'old@x.test', 'reviewer'), ($1, 'notes', 'new@x.test', 'reviewer'), ($1, 'notes', 'set@x.test', 'member')", [i.w.ws]);
  // Legacy's own rows: set@x.test held the retired role too, and its row here was set to member on the new core since.
  for (const email of ["old@x.test", "new@x.test", "set@x.test"]) i.mini.insert(AUTH, "app_roles", { app: "notes", email, role: "reviewer", set_by: "owner@example.test", at: "2026-11-01T00:00:00Z" });
  const vault = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  write(join(vault, "apps/notes/API_KEY"), `key-${SECRET}`);
  write(join(vault, "apps/notes/DATABASE_URL"), `postgres://u:${SECRET}@old/db`);
  write(join(vault, "apps/gone/TOKEN"), `gone-${SECRET}`);
  write(join(vault, "apps/notes/NEW_KEY"), "  \n");
  // A link in the vault copy is never followed: the file it names is outside the app's folder.
  write(join(vault, "outside"), `outside-${SECRET}`);
  symlinkSync(join(vault, "outside"), join(vault, "apps/notes/LINKED"));
  const appHost = { secrets: [], volumes: [{ app: "notes", name: "app-notes_data", kind: "volume" as const, target: "/data" }] };
  const run = () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["apps"], legacyVault: vault, vault: i.vault, appHost });
  return { i, run };
}

describe("carrying legacy's apps", () => {
  test("each declared app gets its shared host and its secrets, the rest is named, and a retry changes nothing", async () => {
    const logged = spyOn(console, "error");
    const { i, run } = await carry();
    await run();
    // Each row takes legacy's host and the default legacy's gate enforced.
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
    // An empty legacy value is unset, not carried; a link in the vault copy is never read.
    expect(String(report.find((r) => r.ref === "notes")?.why)).toContain("secret NEW_KEY: legacy's value is empty");
    expect(i.vault.get("apps/notes/NEW_KEY")).toBeUndefined();
    expect(i.vault.get("apps/notes/LINKED")).toBeUndefined();
    // A role legacy's gate enforced as blocked (the app had retired it) stays blocked; a role it still knew carries.
    expect(await i.q("select email, role from core.app_roles where workspace_id = $1 and app = 'notes' order by email", [i.w.ws])).toEqual([
      { email: "new@x.test", role: "reviewer" },
      { email: "old@x.test", role: "blocked" },
      { email: "set@x.test", role: "member" },
    ]);
    expect(String(report.find((r) => r.ref === "gone")?.why)).toContain("does not start");
    // Verify finds what was carried.
    const check = async () => (await verifyImport(i.owner, i.src, { vault: i.vault })).checks.find((c) => c.name === "apps");
    expect(await check()).toEqual({ name: "apps", ok: true, stop: false, detail: "ok" });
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
    // A share kept at another host keeps its own default too (legacy's member does not open it).
    expect((await i.q("select default_role from core.app_access where app = 'notes'"))[0]?.default_role).toBe("blocked");
    // The line says what landed: neither app claims a host it did not get.
    expect(String((await i.q("select why from cutover.report where kind = 'app' and ref = 'dash'"))[0]?.why)).not.toContain("carries shared at");
    expect(String((await i.q("select why from cutover.report where kind = 'app' and ref = 'notes'"))[0]?.why)).not.toContain("shared at notes.example.test");
    expect((await verifyImport(i.owner, i.src, { vault: i.vault })).checks.find((c) => c.name === "apps")).toEqual({ name: "apps", ok: true, stop: false, detail: "ok" });
  });
});
