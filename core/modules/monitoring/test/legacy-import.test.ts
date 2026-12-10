import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MONITORING_DIR } from "../src/legacy-import.ts";
import { monitoringWorld, type MonitoringWorld } from "./world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";

let h: MonitoringWorld | undefined;
afterEach(async () => {
  h?.stop();
  await h?.close();
  h = undefined;
});

test("legacy state imports and re-imports idempotently", async () => {
  h = await monitoringWorld();
  // A Grafana database as a prefix store stages it: a SQLite file under the module's directory.
  const root = mkdtempSync(join(tmpdir(), "legacy-monitoring-"));
  const rel = `${MONITORING_DIR}grafana/grafana.db`;
  mkdirSync(join(root, MONITORING_DIR, "grafana"), { recursive: true });
  const g = new DatabaseSync(join(root, rel));
  g.exec("create table dashboard (id integer primary key, title text); insert into dashboard values (1, 'Host')");
  g.close();
  const run = () => legacyInvoke(h!, "monitoring", root, [rel]);
  const tasks = async () => (await h!.db.owner.pool.query("select count(*)::int as n from core.tasks")).rows[0];
  const before = await tasks();
  for (let i = 0; i < 2; i++) {
    const r = await run();
    expect(r).toMatchObject({ ok: true, value: { counts: {}, dropped: [{ table: "prometheus" }, { table: "alertmanager" }, { table: "grafana" }] } });
  }
  // Nothing is carried: no task is filed from the legacy state.
  expect(await tasks()).toEqual(before);
});
