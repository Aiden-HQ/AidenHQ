import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort } from "../../../launcher/protocol.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { fixtures, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { ACCOUNTS_DB, APPS_DB } from "../src/legacy-import.ts";
import { appsPart } from "../../../src/apps/index.ts";

// What the import makes live rather than only owed: each open access request and unread feedback item under its legacy id, and
// a deploy ask at the commit each running stateful app served (it gets no first deploy of its own; `pad`, stateless, does).
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  close = undefined;
  await h?.close();
  h = undefined;
}, 30_000);

const at = "2026-12-01T10:00:00.000Z";

test("open requests and the running commits carry as live rows, once", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-import-"));
  cpSync(join(fixtures, "apps-run", "official"), official, { recursive: true });
  cpSync(join(import.meta.dir, ".."), join(official, "apps-platform"), { recursive: true });
  const port: AppPort = { start: async () => Promise.reject(new Error("no start")), stop: async () => undefined, status: async () => null, logs: async () => "", restore: async () => Promise.reject(new Error("nothing kept")), release: async () => undefined, request: async () => ({ status: 401, headers: {}, body: "" }) };
  h = await hostWorld({ livenessMs: 5_000, dirs: { official, local: join(fixtures, "apps-run", "local") }, parts: { apps: appsPart }, apps: { port, images: { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), pull: async (ref) => ref, image: async () => Promise.reject(new Error("no build")) } } });
  const mini = buildLegacyMini({ stores: [ACCOUNTS_DB, APPS_DB] });
  close = () => mini.close();
  for (const [id, app, kind, status, context] of [
    ["req_000000000001", "dash", "access", "open", "from the docs page"],
    ["req_000000000002", "dash", "feedback", "open", null],
    ["req_000000000003", "dash", "access", "done", null],
    ["req_000000000004", "gone", "access", "open", null],
    ["req_000000000005", "dash", "ask", "open", null],
  ] as const)
    mini.insert(ACCOUNTS_DB, "app_requests", { id, app, email: "Ann@Example.TEST", role: "member", text: kind === "feedback" ? "3" : "please", context, at, status, kind });
  mini.insert(APPS_DB, "running", { app: "dash", sha: "a".repeat(40), at: Date.parse(at) });
  mini.insert(APPS_DB, "running", { app: "pad", sha: "b".repeat(40), at: Date.parse(at) });
  mini.insert(APPS_DB, "running", { app: "gone", sha: "c".repeat(40), at: Date.parse(at) });
  const mod = async (sql: string) => (await h!.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"'))).rows;

  const first = await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB], {});
  expect(first).toMatchObject({ ok: true, value: { counts: { app_requests: { carried: 2 } } } });
  expect(await mod("select id, app, kind, email, role, text, context, status, at from <m>.requests order by id")).toEqual([
    { id: "req_000000000001", app: "dash", kind: "access", email: "ann@example.test", role: "member", text: "please", context: "from the docs page", status: "open", at: new Date(at) },
    { id: "req_000000000002", app: "dash", kind: "feedback", email: "ann@example.test", role: "member", text: "3", context: null, status: "open", at: new Date(at) },
  ]);
  expect(await mod("select app, sha, handed from <m>.pending_deploys order by app")).toEqual([
    { app: "dash", sha: "a".repeat(40), handed: false },
  ]);
  // A re-run writes nothing again: it finds the same rows there.
  const again = await legacyInvoke(h, "apps-platform", mini.root, [ACCOUNTS_DB, APPS_DB], {});
  expect(again).toMatchObject({ ok: true, value: { counts: { app_requests: { carried: 2 } } } });
  expect(await mod("select app from <m>.pending_deploys")).toHaveLength(1);
}, 60_000);
