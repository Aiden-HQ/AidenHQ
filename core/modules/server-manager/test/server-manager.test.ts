// Server manager on the real module host and Postgres: a maintenance run asks the owner once and runs only fixed steps, the module
// loads whole as an official module, and it sits in no default bundle. The SSH service is its real API over a stand-in host.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import type { AgentId, TaskId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { rows, serversWorld, type ServersWorld } from "./world.ts";

setDefaultTimeout(120_000);

let x: ServersWorld | undefined;
afterEach(async () => {
  await x?.close();
  x = undefined;
});

const TOOLS = ["server_manager_config", "server_manager_status", "server_manager_check", "server_manager_due", "maintenance_run", "server_manager_host_key_reset", "server_manager_key_set", "server_manager_key_clear"];
async function setup(o: Parameters<typeof serversWorld>[0] = {}) {
  x = await serversWorld(o);
  const w = x.h;
  const agent = await w.agent("rolf");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'server_manager', unnest($3::text[]) on conflict do nothing", [w.ws, agent, TOOLS]);
  return { w, agent, x };
}

// One task whose attempt makes one tool call; resolves with its result.
async function call(w: HostWorld, agent: AgentId, tool: string, args: unknown): Promise<{ result: ToolResult; task: TaskId }> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "server_manager", tool, args })), {}));
  const task = await w.task(agent);
  return { result: await until(`${tool} to answer`, async () => result, 90_000), task };
}
const writesOf = (w: HostWorld, task: TaskId) => w.q("select * from core.writes where task_id = $1", [task]);
const installs = (s: ServersWorld) => s.host.read().filter((c) => /apt-get install /.test(c.cmd));
const FIXED = [
  /^true$/, /^cat \/etc\/os-release$/, /^apt-get -s upgrade$/, /^apt-cache policy /, /^apt-mark showhold$/, /^df -Pk \/(boot)?$/, /^cat \/proc\/sys\/kernel\/random\/boot_id$/, /^test -f \/var\/run\/reboot-required$/,
  /^cat \/var\/run\/reboot-required\.pkgs$/, /^ubuntu-security-status /, /^systemctl (list-units|is-enabled|show) /, /^apt-config dump$/, /^uname -r$/, /^dpkg-query -W$/, /^dpkg --audit$/,
  /^sudo -n (flock -w 600 -x \/var\/lib\/dpkg\/lock-frontend )?(env (LC_ALL=C LANG=C LANGUAGE=C )?DEBIAN_FRONTEND=noninteractive apt-get|apt-get update)/, /^sudo -n lslocks /,
];

test("a maintenance run asks once and runs only fixed steps", async () => {
  const { w, agent, x } = await setup();
  const patch = { machine: "vm-one", action: "patch", mode: "security" };
  // With review `owner` the call is held for one decision, and runs once after it.
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool("run", { connection: "server_manager", tool: "maintenance_run", args: patch })), {}));
  const task = await w.task(agent);
  const dec = await until("the owner's decision", async () => (await w.q("select * from core.decisions where task_id = $1", [task]))[0], 90_000);
  expect(result).toBeUndefined();
  expect(installs(x)).toHaveLength(0);
  await w.tx((t) => w.core.writes.decide(t.tx, t.ws, dec.id, { via: "board", by: { user: w.ownerId }, digest: dec.digest, decision: "approve" }));
  await until("the run to finish", async () => result, 90_000);
  expect(result).toMatchObject({ kind: "ok", result: { ok: true, action: "patch", machine: "vm-one" } });
  expect(await w.q("select count(*)::int as n from core.decisions where task_id = $1", [task])).toEqual([{ n: 1 }]);
  expect((await writesOf(w, task))[0]).toMatchObject({ state: "delivered" });
  // Exactly one install, of the exact list; every command the host was asked is one of the fixed steps.
  expect(installs(x)).toHaveLength(1);
  expect(installs(x)[0]?.cmd).toEndWith("libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4 tzdata=2024b-1ubuntu1.1");
  for (const c of x.host.read()) {
    expect(FIXED.some((re) => re.test(c.cmd))).toBe(true);
    expect(c.cmd).not.toMatch(/[;&|`]|\$\(/);
  }
  // The service saw only fixed fields, and the run is on record with its outcome.
  const sent = x.seen.filter((s) => s.method === "POST" && s.path === "/runs");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.fields.sort()).toEqual(["action", "id", "machine", "mode"]);
  expect(await rows(w, "select action, mode, state, outcome->>'ok' as ok from sm.runs")).toEqual([{ action: "patch", mode: "security", state: "done", ok: "true" }]);
  expect(await rows(w, "select pending is not null as pending from sm.reboots")).toEqual([{ pending: true }]);

  // A free-form command is refused before the service is reached.
  const before = x.seen.length;
  const forged = await call(w, agent, "maintenance_run", { ...patch, command: "rm -rf /" });
  expect(forged.result).toMatchObject({ kind: "refused", code: "bad_args" });
  const worse = await call(w, agent, "maintenance_run", { machine: "vm-one", action: "exec", command: "id" });
  expect(worse.result).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(x.seen.length).toBe(before);
  expect(installs(x)).toHaveLength(1);

  // With review `none` it runs without a card.
  await w.q("update core.tools set review = 'none' where workspace_id = $1 and connection = 'server_manager' and tool = 'maintenance_run'", [w.ws]);
  const free = await call(w, agent, "maintenance_run", patch);
  expect(free.result).toMatchObject({ kind: "ok", result: { ok: true } });
  expect(await w.q("select count(*)::int as n from core.decisions where task_id = $1", [free.task])).toEqual([{ n: 0 }]);
  expect(installs(x)).toHaveLength(2);
});

test("the schedule offers a due run once, and a slot never offered twice; reads and owner tools are as declared", async () => {
  const { w, agent, x } = await setup({ machines: [{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00", security_minutes: 15 }] });
  // A fresh machine is not due at the moment it is first seen (quiet start).
  const first = await call(w, agent, "server_manager_due", {});
  expect(first.result).toMatchObject({ kind: "ok", result: { due: [] } });
  expect(await rows(w, "select count(*)::int as n from sm.seen")).toEqual([{ n: 1 }]);
  // Seen long ago, its current slot is due: checked once, offered with the hash the check showed, and recorded.
  await w.q("select 1");
  await rows(w, "update sm.seen set at = now() - interval '3 days'");
  const second = await call(w, agent, "server_manager_due", {});
  const items = (second.result as { result: { due: { run: Record<string, unknown> }[] } }).result.due;
  expect(items).toHaveLength(1);
  expect(items[0]?.run).toMatchObject({ machine: "vm-one", action: "patch", hash: expect.stringMatching(/^[0-9a-f]{64}$/), slot: expect.stringMatching(/^(security|full)\|/) });
  const third = await call(w, agent, "server_manager_due", {});
  expect((third.result as { result: { due: unknown[] } }).result.due).toEqual([]);
  expect(installs(x)).toHaveLength(0);
  // A slot offered long ago and never finished is released, and is due again.
  await rows(w, "update sm.slots set started_at = now() - interval '13 hours'");
  const again = await call(w, agent, "server_manager_due", {});
  expect((again.result as { result: { due: unknown[] } }).result.due).toHaveLength(1);
  // The owner's own tools refuse an agent's attempt, whatever it names.
  const owned = (ref?: object) => w.host.workers.invoke("server-manager", "tool:server_manager.server_manager_key_clear", { key: "vm-one-key" }, 20_000, { bound: { connection: "server_manager", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  const attempt = { ws: w.ws, agent, task: first.task, attempt: "a1", fence: 1, authority: "owner" };
  expect(await owned(attempt)).toMatchObject({ why: expect.stringContaining("the owner's") });
  // Without an attempt (the owner's own session) the call reaches the service, which refuses a key a machine still names.
  expect(await owned()).toMatchObject({ why: expect.stringContaining("still used by vm-one") });
  const status = await call(w, agent, "server_manager_status", {});
  expect(status.result).toMatchObject({ kind: "ok", result: { servers: [{ name: "vm-one", state: "ok", pending: 3 }] } });
});

test("server-manager is in no default bundle", () => {
  const bundle: unknown = JSON.parse(readFileSync(new URL("../../defaults.json", import.meta.url), "utf8"));
  expect(JSON.stringify(bundle)).not.toContain("server-manager");
});

test("the manifest loads with no unfinished port step, as an official module", () => {
  const raw: unknown = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8"));
  const parsed = parseManifest(raw, "official");
  expect(parsed.ok ? [] : parsed.errors).toEqual([]);
  expect(JSON.stringify(raw)).not.toContain("TODO(port)");
});
