import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { SLACK_DB } from "../src/legacy-import.ts";

const here = new URL("..", import.meta.url).pathname;
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

test("the legacy slack-live store: bindings and notes carry, owed events are owed once each, the rest is listed with why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (!h.host.registry.modules.has("slack")) throw new Error(`slack did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  const mini = buildLegacyMini({ stores: [SLACK_DB] });
  close = () => mini.close();
  const ev = (id: string) => JSON.stringify({ id, kind: "slack.message" });
  mini.insert(SLACK_DB, "outbox", { target: "kernel", payload: ev("Ev1"), created_at: 1, dead: 0 });
  mini.insert(SLACK_DB, "outbox", { target: "kernel", payload: ev("Ev2"), created_at: 2, dead: 1 });
  // Not attested yet: owed too; one already in the outbox is owed once.
  mini.insert(SLACK_DB, "kv", { k: "replay:Ev3", v: JSON.stringify({ e: { id: "Ev3" }, at: 3 }) });
  mini.insert(SLACK_DB, "kv", { k: "replay:Ev1", v: JSON.stringify({ e: { id: "Ev1" }, at: 1 }) });
  mini.insert(SLACK_DB, "kv", { k: "bind:C0BOUND01", v: JSON.stringify({ agent: "ada", by: "UOWNER", at: 1 }) });
  mini.insert(SLACK_DB, "kv", { k: "bind:C0GONE001", v: JSON.stringify({ agent: "retired", by: "UOWNER", at: 1 }) });
  mini.insert(SLACK_DB, "kv", { k: "mem:C0BOUND01", v: JSON.stringify({ note: "launch on Friday", revision: 3, updated_at: Date.parse("2026-11-20T10:00:00Z"), provenance: "slack:1.2" }) });
  mini.insert(SLACK_DB, "kv", { k: "mem:C0GONE001", v: JSON.stringify({ note: "old", revision: 1, updated_at: 1, provenance: "" }) });
  mini.insert(SLACK_DB, "kv", { k: "1701000000.000100", v: "1" });
  mini.insert(SLACK_DB, "pair_codes", { hash: "h", expires_at: 1 });
  mini.insert(SLACK_DB, "pair_owner", { id: 1, user_id: "UOWNER", channel: "D0OWNER", paired_at: 1 });
  const ada = "11111111-1111-4111-8111-111111111111";
  const run = () => legacyInvoke(h!, "slack", mini.root, [SLACK_DB], { keys: { ada } });
  for (let i = 0; i < 2; i++) {
    const r = await run();
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const v = r.value as { counts: Record<string, unknown>; dropped: { table: string; why: string }[]; obligations: unknown[] };
    expect(v.obligations).toEqual([
      { legacyRef: "1", key: "outbox:Ev1", state: "outbox", file: SLACK_DB },
      { legacyRef: "replay:Ev3", key: "outbox:Ev3", state: "kv.replay", file: SLACK_DB },
    ]);
    expect(v.counts).toMatchObject({ bindings: { carried: 1 }, channel_memory: { carried: 1 }, owner_dm: { read: 1, carried: 1 } });
    const why = v.dropped.map((d) => `${d.table}: ${d.why}`).sort();
    expect(why).toEqual([
      "kv.bind: 1 rows: a binding to a channel or agent the new core does not have",
      "kv.mem: 1 rows: a note on a channel no longer bound",
      "kv.other: 1 rows: event-seen and socket marks of the old process",
      "outbox: 1 rows: given up by legacy itself (dead) or not for the kernel's log",
      "pair_codes: 1 rows: short-lived pairing codes; the Board mints new ones",
    ]);
  }
  const rows = await h.db.owner.pool.query("select channel, agent::text from mod_slack.bindings");
  expect(rows.rows).toEqual([{ channel: "C0BOUND01", agent: ada }]);
  expect((await h.db.owner.pool.query("select owner, channel from mod_slack.owner_dm")).rows).toEqual([{ owner: "UOWNER", channel: "D0OWNER" }]);
  const notes = await h.db.owner.pool.query("select channel, note, revision, updated_at, task from mod_slack.channel_memory");
  expect(notes.rows).toEqual([{ channel: "C0BOUND01", note: "launch on Friday", revision: 3, updated_at: new Date("2026-11-20T10:00:00Z"), task: null }]);
});
