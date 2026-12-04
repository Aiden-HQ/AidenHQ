import { expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourcesProvisioner } from "../src/warehouse-sources.js";
import { wh, verifier, warehouse } from "./warehouse-sources-kit.js";

// The sources' roles and schemas against real Postgres SQL (PGlite): a warehouse set up the way the old fixed-list script left
// it keeps every role's config, membership, schema owner and grants when the compiled list takes over, and a second run
// changes nothing.

it("refuses a list value outside its alphabet before anything runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wh-"));
  const points = join(dir, "warehouse.json");
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_x", login: "x'; DROP ROLE writers; --" }] }));
  const run = sourcesProvisioner({ points, sql: join(import.meta.dirname, "../sql/sources.sql"), container: async () => "c1", run: async () => { throw new Error("ran"); }, log: { info: () => {} } });
  await expect(run()).rejects.toThrow(/src_x's login is not a SCRAM verifier/);
});
