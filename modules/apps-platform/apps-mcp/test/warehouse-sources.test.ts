import { expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourcesProvisioner } from "../src/warehouse-sources.js";
import { wh, verifier, warehouse, snapshot, password } from "./warehouse-sources-kit.js";

// The sources' roles and schemas against real Postgres SQL (PGlite): a warehouse set up the way the old fixed-list script left
// it keeps every role's config, membership, schema owner and grants when the compiled list takes over, and a second run
// changes nothing.

it("takes over a live warehouse's sources without changing a role, schema or grant, and runs once per change", async () => {
  const pg = await warehouse();
  const before = await snapshot(pg);
  const dir = mkdtempSync(join(tmpdir(), "wh-"));
  const points = join(dir, "warehouse.json");
  const views = [{ name: "items", time: "ingested_at" }];
  // src_gone left the list; src_beta's secret has no value yet (no login).
  writeFileSync(points, JSON.stringify({ sources: [
    { schema: "src_alpha", writer: "sync", module: "alpha", about: "a", views, login: verifier("A") },
    { schema: "src_beta", writer: "sync", module: "beta", about: "b", views },
    { schema: "src_tasks", writer: "warehouse-search", module: "warehouse", extensions: true, login: verifier("T") },
  ] }));
  const scripts: string[] = [];
  const run = sourcesProvisioner({ points, sql: join(import.meta.dirname, "../sql/sources.sql"), container: async () => "c1", run: async (s) => { scripts.push(s); await pg.exec(s); }, log: { info: () => {} } });
  const betaPw = await password(pg, "src_beta");
  await run();
  await run();
  expect(scripts.length).toBe(1); // nothing changed: no second run
  expect((await pg.query<{ s: string }>(`SELECT current_setting('lock_timeout') AS s`)).rows[0]?.s).toBe("5s");
  expect(await snapshot(pg)).toEqual(before);
  expect(await password(pg, "src_alpha")).toBe(verifier("A"));
  expect(await password(pg, "src_tasks")).toBe(verifier("T"));
  expect(await password(pg, "src_beta")).toBe(betaPw);
  // src_meta is in place, and the session setting holding the list is cleared.
  expect((await pg.query(`SELECT to_regclass('src_meta.ingest_run') AS t`)).rows[0]).toEqual({ t: "src_meta.ingest_run" });
  expect((await pg.query<{ s: string }>(`SELECT current_setting('aidenhq.sources') AS s`)).rows[0]?.s).toBe("");
  // A changed list runs again: a new source's role is created from its verifier, and the sources it no longer names stay.
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_new", writer: "w", module: "n", login: verifier("N") }] }));
  await run();
  expect(await password(pg, "src_new")).toBe(verifier("N"));
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "src_new")).toMatchObject({ owner: "src_new" });
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "src_alpha")).toEqual(before.schemas.find((s) => s.nspname === "src_alpha"));
  // A source that stops using the extensions loses schema public.
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_tasks", writer: "warehouse-search", module: "warehouse" }] }));
  await run();
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "public")?.acl).not.toContain("src_tasks");
});
