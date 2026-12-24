// Server manager on the real module host and Postgres: a maintenance run runs only fixed steps (and asks the owner once when they chose to approve runs), the module
// loads whole as an official module, and it sits in no default bundle. The SSH service is its real API over a stand-in host.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import type { AgentId, TaskId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { listHash } from "../service/src/apt.ts";
import { pendingId } from "../service/src/reboot.ts";
import { PIN, REBOOT_STATE } from "../service/test/host.ts";
import { KEY_MAP_FILE, rows, serversWorld, type ServersWorld } from "./world.ts";
import { validateDecl } from "../../../src/sources/index.ts";

setDefaultTimeout(400_000);

// One world for the file: booting the module worker is the cost, so each test starts from empty module tables, the default machine and the default review.
let x: ServersWorld;
let rolf: AgentId;
let review: string | undefined;
const VM = { name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00" };
beforeAll(async () => {
  x = await serversWorld({ settings: { get: (_m, key) => (key === "server_maintenance_review" ? review : undefined) } });
  rolf = await x.h.agent("rolf");
  await x.h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'server_manager', unnest($3::text[]) on conflict do nothing", [x.h.ws, rolf, TOOLS]);
});
afterAll(async () => {
  await x.close();
});
/** The module's tables emptied, the host's record cleared and the machines set: what a test starts from. */
async function reset(machines: Record<string, unknown>[] = [VM]) {
  await rows(x.h, "truncate sm.machines, sm.slots, sm.runs");
  x.host.reset();
  x.seen.length = 0;
  x.setMachines(machines);
  // The saved setting is what the service runs: a run is held only while the two differ.
  const cur = (await x.h.core.settings.read(x.h.ws, [{ kind: "setting", key: "servers_machines" }]))[0];
  const saved = await x.h.core.settings.save(x.h.ws, { changes: [{ subject: { kind: "setting", key: "servers_machines" }, value: machines, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
  if ("code" in saved) throw new Error(saved.why);
  review = undefined;
}
/** One named step of a journey: a failure says which. */
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (e) { if (e instanceof Error) e.message = `${name}: ${e.message}`; throw e; }
}

const TOOLS = ["server_manager_config", "server_manager_status", "server_manager_check", "server_manager_due", "maintenance_run", "server_manager_host_key_reset"];
async function setup(machines?: Record<string, unknown>[]) {
  await reset(machines);
  return { w: x.h, agent: rolf, x };
}

// One task whose attempt makes one tool call; resolves with its result.
async function call(w: HostWorld, agent: AgentId, tool: string, args: unknown): Promise<{ result: ToolResult; task: TaskId }> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "server_manager", tool, args })), {}));
  const task = await w.task(agent);
  return { result: await until(`${tool} to answer`, async () => result, 200_000), task };
}
async function settled(w: HostWorld, agent: AgentId): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await call(w, agent, "server_manager_status", {});
    if ((await rows(w, "select count(*)::int as n from sm.runs where state = 'running'"))[0]?.n === 0) return;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error("a run never settled");
}
/** The service calls that read or act on a machine: each call's key sync (PUT /keys) is not one. */
const reads = (s: ServersWorld) => s.seen.filter((c) => c.path !== "/keys").length;
const writesOf = (w: HostWorld, task: TaskId) => w.q("select * from core.writes where task_id = $1", [task]);
const installs = (s: ServersWorld) => s.host.read().filter((c) => /apt-get install /.test(c.cmd));
const FIXED = [
  /^true$/, /^cat \/etc\/os-release$/, /^apt-get -s upgrade$/, /^apt-mark showhold$/, /^df -Pk \/(boot)?$/, /^cat \/proc\/sys\/kernel\/random\/boot_id$/, /^test -f \/var\/run\/reboot-required$/,
  /^cat \/var\/run\/reboot-required\.pkgs$/, /^ubuntu-security-status /, /^systemctl (list-units|is-enabled|is-active|show) /, /^apt-config dump$/, /^uname -r$/, /^dpkg-query -W$/, /^dpkg --audit$/,
  /^sudo -n (flock -w 600 -x \/var\/lib\/dpkg\/lock-frontend )?(env (LC_ALL=C LANG=C LANGUAGE=C )?DEBIAN_FRONTEND=noninteractive apt-get|apt-get update)/, /^sudo -n lslocks /,
];

test("a maintenance run runs only fixed steps, and asks once when the owner chose to approve runs", async () => {
  // The owner's setting, read live at each review.
  const { w, agent, x } = await setup();
  review = "owner";
  // What a check shows on this host: the exact set's hash and the host key the run is bound to.
  const patch = { machine: "vm-one", action: "patch", mode: "security", hash: listHash(["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]), fingerprint: PIN };
  // With review `owner` (the owner's own choice) the call is held for one decision, and runs once after it.
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool("run", { connection: "server_manager", tool: "maintenance_run", args: patch })), {}));
  const task = await w.task(agent);
  const dec = await until("the owner's decision", async () => (await w.q("select * from core.decisions where task_id = $1", [task]))[0], 90_000);
  expect(result).toBeUndefined();
  expect(installs(x)).toHaveLength(0);
  await w.tx((t) => w.core.writes.decide(t.tx, t.ws, dec.id, { via: "board", by: { user: w.ownerId }, digest: dec.digest, decision: "approve" }));
  await until("the run to finish", async () => result, 200_000);
  expect(result).toMatchObject({ kind: "ok", result: { action: "patch", machine: "vm-one" } });
  // A run that outlasts the call's wait answers "running"; the status tool then records its outcome when the service has it.
  await settled(w, agent);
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
  expect(sent[0]?.fields.sort()).toEqual(["action", "fingerprint", "hash", "id", "machine", "mode", "windowed"]);
  expect(await rows(w, "select action, mode, state, outcome->>'ok' as ok from sm.runs order by started_at")).toEqual([{ action: "patch", mode: "security", state: "done", ok: "true" }]);
  expect(await rows(w, "select pending is not null as pending from sm.machines where pending is not null")).toEqual([{ pending: true }]);

  // A free-form command is refused before the service is reached.
  const before = reads(x);
  const forged = await call(w, agent, "maintenance_run", { ...patch, command: "rm -rf /" });
  expect(forged.result).toMatchObject({ kind: "refused", code: "bad_args" });
  const worse = await call(w, agent, "maintenance_run", { machine: "vm-one", action: "exec", command: "id" });
  expect(worse.result).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(reads(x)).toBe(before);
  expect(installs(x)).toHaveLength(1);

  // With review `none` (the default) it runs without a card.
  review = "none";
  const free = await call(w, agent, "maintenance_run", patch);
  expect(free.result).toMatchObject({ kind: "ok" });
  await settled(w, agent);
  expect(await w.q("select count(*)::int as n from core.decisions where task_id = $1", [free.task])).toEqual([{ n: 0 }]);
  expect(installs(x)).toHaveLength(2);
});

// The weekly pass is placed twelve hours ahead of the clock, so the lookback holds no pass from before the machine was seen and the test does not depend on the day it runs.
const ahead = () => {
  const t = new Date(Date.now() + 12 * 3_600_000);
  return { weekly_day: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][t.getUTCDay()], weekly_time: `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}` };
};
type Due = { result: { due: { run: Record<string, unknown> }[] } };

test("scheduling: a due slot is offered once and a stale one again, upkeep files one task for a due run, and a slot checked while the window is shut waits", async () => {
  await step("the schedule offers a due slot once, never the same slot twice, and a stale slot again; owner tools refuse an agent", async () => {
    const { w, agent } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00", security_minutes: 15, ...ahead() }]);
    // A fresh machine is not due at the moment it is first seen (quiet start).
    const first = await call(w, agent, "server_manager_due", {});
    expect(first.result).toMatchObject({ kind: "ok", result: { due: [] } });
    expect(await rows(w, "select count(*)::int as n from sm.machines where seen_at is not null")).toEqual([{ n: 1 }]);
    // Seen three hours ago, its current slot is due: checked once, offered with the hash and host key the check showed, and recorded.
    await rows(w, "update sm.machines set seen_at = now() - interval '3 hours'");
    const second = (await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] };
    // The stand-in host also has a reboot pending, which its own flow offers beside the patch.
    const items = second.result.due.filter((i) => i.run.action === "patch");
    expect(items).toHaveLength(1);
    const slotKey = String(items[0]?.run.slot);
    expect(items[0]?.run).toMatchObject({ machine: "vm-one", action: "patch", mode: "security", hash: expect.stringMatching(/^[0-9a-f]{64}$/), fingerprint: expect.stringMatching(/^SHA256:/), slot: expect.stringMatching(/^security\|/) });
    // The same slot is never offered twice (a later call may meet the next slot, which is a different one).
    const third = (await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] };
    expect(third.result.due.map((i) => i.run.slot)).not.toContain(slotKey);
    expect(await rows(w, "select count(*)::int as n from sm.slots where slot = $1", [slotKey.split("|")[1]])).toEqual([{ n: 1 }]);
    // A slot offered long ago and never finished is released, and is due again.
    await rows(w, "update sm.slots set started_at = now() - interval '13 hours'");
    const again = (await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] };
    expect(again.result.due.map((i) => i.run.slot)).toContain(slotKey);
    // The owner's own tools refuse an agent's attempt, whatever it names.
    const owned = (ref?: object) => w.host.workers.invoke("server-manager", "tool:server_manager.server_manager_host_key_reset", { machine: "vm-one", fingerprint: PIN }, 20_000, { bound: { connection: "server_manager", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
    const attempt = { ws: w.ws, agent, task: first.task, attempt: "a1", fence: 1, authority: "owner" };
    expect(await owned(attempt)).toMatchObject({ why: expect.stringContaining("the owner's") });
    // Without an attempt (the owner's own session) the call reaches the service.
    expect(await owned()).not.toMatchObject({ why: expect.stringContaining("the owner's") });
    const status = await call(w, agent, "server_manager_status", {});
    expect(status.result).toMatchObject({ kind: "ok", result: { servers: [{ name: "vm-one", state: "ok", pending: 3 }] } });
  });

  await step("a machine removed and added again starts quiet, and every due machine's refresh gets its full bound", async () => {
    const six = ["a", "b", "c", "d", "e", "f"].map((n) => ({ name: `vm-${n}`, address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00", security_minutes: 15, ...ahead() }));
    const { w, agent } = await setup(six);
    await call(w, agent, "server_manager_due", {});
    await rows(w, "update sm.machines set seen_at = now() - interval '3 hours'");
    const offered = (await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] };
    expect(offered.result.due.filter((i) => i.run.action === "patch").map((i) => i.run.machine).sort()).toEqual(six.map((m) => m.name));
    // Dropped from the settings, a machine's row (its readout, first-seen time and pending reboot) goes with it, so added again it is first seen anew and its quiet start applies.
    await rows(w, "update sm.machines set pending = 'p', pending_fingerprint = $1, noted_at = now() where machine = 'vm-a'", [PIN]);
    x.setMachines([six[1] as Record<string, unknown>]);
    await call(w, agent, "server_manager_status", {});
    expect(await rows(w, "select machine from sm.machines order by machine")).toEqual([{ machine: "vm-b" }]);
  });

  await step("the Servers page's draft is judged against the saved setting, not the running service", async () => {
    const { w } = await setup([{ ...VM }]);
    const edit = async (machines: unknown[], extra: object = {}) => {
      const r = await w.host.workers.invoke("server-manager", "tool:server_manager.server_manager_config", { edits: { machines, ...extra } }, 20_000, { bound: { connection: "server_manager", account: "default" } });
      if (!("ok" in r)) throw new Error(r.why);
      return r.value as { changes: string[]; problems: unknown[] };
    };
    // The setting holds a server the running service has not loaded yet: the draft that keeps it adds nothing, and one that drops it names its removal.
    const save = async (value: unknown[]) => {
      const cur = (await w.core.settings.read(w.ws, [{ kind: "setting", key: "servers_machines" }]))[0];
      const r = await w.core.settings.save(w.ws, { changes: [{ subject: { kind: "setting", key: "servers_machines" }, value, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
      if ("code" in r) throw new Error(r.why);
    };
    const newer = { name: "vm-new", address: "vm-new", user: "user", key: "k-new" };
    await save([VM, newer]);
    expect((await edit([VM, newer])).changes).toEqual([]);
    expect((await edit([VM])).changes).toEqual(["vm-new removed"]);
    // A saved entry the module refuses holds every edit until the owner chooses to remove it.
    await save([VM, { name: "old-box", address: "Bad Address", user: "u", key: "k" }]);
    expect((await edit([{ ...VM, user: "deploy" }])).problems).not.toEqual([]);
    expect((await edit([VM], { discard_refused: true })).changes).toEqual(["old-box removed (it was refused)"]);
  });

  await step("a run waits while the saved entry differs from the one the service runs", async () => {
    const { w } = await setup([{ ...VM }]);
    const run = () => w.host.workers.invoke("server-manager", "tool:server_manager.maintenance_run", { machine: "vm-one", action: "reboot", pending_id: "p1", fingerprint: PIN }, 20_000, { bound: { connection: "server_manager", account: "default" } });
    const cur = (await w.core.settings.read(w.ws, [{ kind: "setting", key: "servers_machines" }]))[0];
    const r = await w.core.settings.save(w.ws, { changes: [{ subject: { kind: "setting", key: "servers_machines" }, value: [{ ...VM, address: "vm-replacement" }], base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
    if ("code" in r) throw new Error(r.why);
    const before = reads(x);
    const held = await run();
    expect("ok" in held).toBe(false);
    if (!("ok" in held)) expect(held.why).toContain("not applied");
    expect(reads(x)).toBe(before + 1);
  });

  await step("upkeep runs in code: a pass with nothing due files nothing, and a due run becomes one task for the agent", async () => {
    const { w } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00", security_minutes: 15, ...ahead() }]);
    const op = async (name: string, input: unknown, bound = true) => {
      const r = await w.host.workers.invoke("server-manager", name, input, 200_000, bound ? { bound: { connection: "server_manager", account: "default" } } : {});
      if (!("ok" in r)) throw new Error(`${name} failed: ${r.why}`);
      return r.value;
    };
    const decl = (await op("source:due.decl", {}, false)) as { decl: unknown };
    expect(validateDecl(decl.decl)).toMatchObject({ name: "due", tables: [{ name: "pass", announce: { kind: "server_manager.due" } }] });
    const fetch = async () => ((await op("source:due.fetch", { account: "default", scope: "schedule", from: { since: new Date().toISOString() }, mode: "live" })) as { page: { items: Record<string, unknown>[] } }).page.items;
    // First seen now: nothing due, no row, so no task and no model run.
    expect((await fetch()).filter((i) => i.row)).toEqual([]);
    // Seen three hours ago: its slot is due, one row with the exact run.
    await rows(w, "update sm.machines set seen_at = now() - interval '3 hours'");
    const page = await fetch();
    const row = page.find((i) => i.row)?.row as { id: string; due: { run: Record<string, unknown> }[]; notes: string[] };
    expect(page).toContainEqual(expect.objectContaining({ table: "pass" }));
    const patches = row.due.filter((i) => i.run.action === "patch");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.run).toMatchObject({ machine: "vm-one", action: "patch", mode: "security" });
    // Its announcement files one task for the Server Manager naming that run; a batch delivered again files nothing new.
    const event = { position: "77", source: "server-manager", connection: "server_manager", kind: "server_manager.due", actor: { kind: "connector", connection: "server_manager", externalId: "", attestedOwner: false }, body: { resource: row.id, kind: "server_manager.due", data: row } };
    const first = (await op("subscriber:server-manager.on_due", { events: [event] }, false)) as Record<string, unknown>[];
    expect(first).toEqual([expect.objectContaining({ kind: "create_task", agent: "server-manager", markers: [`due:${row.id}`], body: expect.stringContaining(JSON.stringify(patches[0]?.run)) })]);
    expect(await op("subscriber:server-manager.on_due", { events: [event] }, false)).toEqual(first);
  });

  await step("a security slot checked while the window is shut waits, is not checked again, and stays due", async () => {
    const at = (plus: number) => { const t = new Date(Date.now() + plus * 60_000); return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
    const { w, agent, x } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: at(120), quiet_end: at(180), security_minutes: 15, ...ahead() }]);
    await rows(w, "insert into sm.machines (machine, seen_at) values ('vm-one', now() - interval '3 hours')");
    const checks = () => x.seen.filter((s) => s.path === "/check").length;
    expect(((await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] }).result.due).toEqual([]);
    expect(checks()).toBe(1);
    expect(await rows(w, "select waiting, done_at from sm.slots")).toEqual([{ waiting: true, done_at: null }]);
    // The inventory ran once; the same slot is still due but is not checked again while the window stays shut.
    expect(((await call(w, agent, "server_manager_due", {})).result as { result: Due["result"] }).result.due).toEqual([]);
    // Every slot is checked exactly once (a call that crossed into the next 15 minutes meets a new slot, which is its own).
    expect(checks()).toBe((await rows(w, "select count(*)::int as n from sm.slots where waiting"))[0]?.n);
  });
});

test("run records and reboot guards: a submitted run is read as cut off only when the service does not know it, a deferred reboot keeps its pending id, and a machine that asks reboots only from the owner's press", async () => {
  await step("a run still being submitted is never read as cut off; a submitted run the service does not know is", async () => {
    const { w, agent } = await setup();
    await rows(w, "insert into sm.runs (id, machine, action, mode, state) values ('abcdef0123456789abcdef0123456789', 'vm-one', 'patch', 'security', 'running')");
    await call(w, agent, "server_manager_status", {});
    expect(await rows(w, "select state from sm.runs")).toEqual([{ state: "running" }]);
    await rows(w, "update sm.runs set submitted = true");
    await call(w, agent, "server_manager_status", {});
    expect(await rows(w, "select state from sm.runs")).toEqual([{ state: "interrupted" }]);
  });

  await step("a reboot deferred by a closed window keeps its pending id and host key and is offered again when a window opens", async () => {
    const at = (plus: number) => { const t = new Date(Date.now() + plus * 60_000); return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
    const { w, agent } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: at(120), quiet_end: at(180) }]);
    const pending = pendingId(REBOOT_STATE);
    const run = await call(w, agent, "maintenance_run", { machine: "vm-one", action: "reboot", pending_id: pending, fingerprint: PIN });
    expect(run.result).toMatchObject({ kind: "ok", result: { refused: "deferred" } });
    expect(await rows(w, "select pending, pending_fingerprint as fingerprint, offered_at from sm.machines where pending is not null")).toEqual([{ pending, fingerprint: PIN, offered_at: null }]);
    expect(await rows(w, "select state from sm.runs")).toEqual([{ state: "done" }]);
  });

  await step("a reboot a check finds already pending enters the machine's flow once: offered in the window, or told once on a machine that asks", async () => {
    const { w, agent } = await setup([{ ...VM, name: "vm-auto" }, { ...VM, name: "vm-ask", reboot_policy: "ask" }]);
    const pending = pendingId(REBOOT_STATE);
    await call(w, agent, "server_manager_check", {});
    expect(await rows(w, "select machine, pending, pending_fingerprint as fingerprint from sm.machines where pending is not null order by machine")).toEqual([
      { machine: "vm-ask", pending, fingerprint: PIN },
      { machine: "vm-auto", pending, fingerprint: PIN },
    ]);
    await call(w, agent, "server_manager_check", {});
    expect(await rows(w, "select count(*)::int as n from sm.machines where pending is not null and offered_at is null")).toEqual([{ n: 2 }]);
    const due = (await call(w, agent, "server_manager_due", {})).result as { result: { due: { run: Record<string, unknown> }[]; notes: string[] } };
    expect(due.result.due.map((i) => i.run)).toEqual([{ machine: "vm-auto", action: "reboot", pending_id: pending, fingerprint: PIN }]);
    expect(due.result.notes.filter((n) => n.startsWith("vm-ask: a reboot is pending"))).toHaveLength(1);
    const again = (await call(w, agent, "server_manager_due", {})).result as { result: { due: unknown[]; notes: string[] } };
    expect(again.result.due).toEqual([]);
    expect(again.result.notes.filter((n) => n.includes("a reboot is pending"))).toEqual([]);
  });

  await step("a reboot retired after 12 hours is reported once and not revived by the next check", async () => {
    const { w, agent } = await setup([{ ...VM }]);
    await call(w, agent, "server_manager_check", {});
    await rows(w, "update sm.machines set noted_at = now() - interval '13 hours'");
    const first = (await call(w, agent, "server_manager_due", {})).result as { result: { due: unknown[]; notes: string[] } };
    expect(first.result.due).toEqual([]);
    expect(first.result.notes.filter((n) => n.includes("older than 12 hours"))).toHaveLength(1);
    await call(w, agent, "server_manager_check", {});
    const next = (await call(w, agent, "server_manager_due", {})).result as { result: { due: unknown[]; notes: string[] } };
    expect(next.result.due).toEqual([]);
    expect(next.result.notes.filter((n) => n.includes("reboot"))).toEqual([]);
    expect(await rows(w, "select noted_at < now() - interval '12 hours' as old, offered_at is not null as offered from sm.machines where pending is not null")).toEqual([{ old: true, offered: true }]);
  });

  await step("a deferred patch frees its slot for the next window, and a check that finds no reboot needed clears a queued one", async () => {
    const at = (plus: number) => { const t = new Date(Date.now() + plus * 60_000); return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
    const { w, agent, x } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: at(120), quiet_end: at(180) }]);
    await rows(w, "insert into sm.slots (machine, kind, slot) values ('vm-one', 'full', '2026-12-14@03:00')");
    const deferred = await call(w, agent, "maintenance_run", { machine: "vm-one", action: "patch", mode: "full", hash: "a".repeat(64), fingerprint: PIN, slot: "full|2026-12-14@03:00" });
    expect(deferred.result).toMatchObject({ kind: "ok", result: { refused: "deferred" } });
    expect(await rows(w, "select count(*)::int as n from sm.slots")).toEqual([{ n: 0 }]);
    await call(w, agent, "server_manager_check", {});
    expect(await rows(w, "select count(*)::int as n from sm.machines where pending is not null")).toEqual([{ n: 1 }]);
    x.host.setRebootNeeded(false);
    await call(w, agent, "server_manager_check", {});
    expect(await rows(w, "select count(*)::int as n from sm.machines where pending is not null")).toEqual([{ n: 0 }]);
  });

  await step("a machine that asks before it reboots reboots only from the owner's own press", async () => {
    const { w, agent } = await setup([{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00", reboot_policy: "ask" }]);
    const task = await w.task(agent);
    const reboot = { machine: "vm-one", action: "reboot", pending_id: pendingId(REBOOT_STATE), fingerprint: PIN };
    const asAgent = await w.host.workers.invoke("server-manager", "tool:server_manager.maintenance_run", reboot, 20_000, { bound: { connection: "server_manager", account: "default" }, ref: { ws: w.ws, agent, task, attempt: "a1", fence: 1, authority: "owner" } as never });
    expect(asAgent).toMatchObject({ why: expect.stringContaining("asks before it reboots") });
    expect(await rows(w, "select count(*)::int as n from sm.runs")).toEqual([{ n: 0 }]);
  });
});

test("the owner's private key reaches the service from the vault alone: no write, event or row anywhere holds its text, a check uses it, and a clear is refused while a machine names it", async () => {
  const { w, agent, x } = await setup();
  const secret = { name: "servers_keys", key: "vm-one-key" } as const;
  const check = async () => (await call(w, agent, "server_manager_check", {})).result;
  // Typed into the Sign-ins panel: the kernel's own check of the pasted value, then the vault. A value that is no key is refused before it is stored.
  expect(await w.core.settings.checkSecret(w.ws, { module: "server-manager", ...secret, op: "set", value: { private_key: "not a key" } })).toMatchObject({ code: "invalid" });
  const pem = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ");
  const typed = `${pem}\nUNIQUE-MARKER-${"b3BlbnNzaC1rZXk".repeat(4)}\n${pem.replace("BEGIN", "END")}\n`;
  expect(await w.core.settings.checkSecret(w.ws, { module: "server-manager", ...secret, op: "set", value: { private_key: typed } })).toBeUndefined();
  w.vault.vault.put(KEY_MAP_FILE, JSON.stringify({ "vm-one-key": { private_key: typed } }));
  expect(await check()).toMatchObject({ kind: "ok", result: { checked: [{ name: "vm-one", state: "ok" }] } });
  expect(x.seen.some((c) => c.method === "PUT" && c.path === "/keys")).toBe(true);
  // Nothing durable holds the text: every table of the core and of the module is read for the marker.
  const tables = await w.q("select table_schema as s, table_name as t from information_schema.tables where table_type = 'BASE TABLE' and (table_schema = 'core' or table_schema = 'mod_server_manager')");
  for (const t of tables as { s: string; t: string }[]) {
    const hit = await w.q(`select 1 from "${t.s}"."${t.t}" r where r::text like '%UNIQUE-MARKER%' limit 1`);
    expect(hit, `${t.s}.${t.t} holds the key`).toHaveLength(0);
  }
  // A clear is refused while a saved machine names the key, and goes through once none does.
  expect(await w.core.settings.checkSecret(w.ws, { module: "server-manager", ...secret, op: "clear" })).toMatchObject({ code: "invalid", why: expect.stringContaining("still used by vm-one") });
  expect(await w.core.settings.checkSecret(w.ws, { module: "server-manager", name: "servers_keys", op: "clear" })).toMatchObject({ code: "invalid", why: expect.stringContaining("still used by vm-one") });
  w.vault.vault.put(KEY_MAP_FILE, JSON.stringify({}));
  await check();
  expect(x.seen.filter((c) => c.method === "PUT" && c.path === "/keys").length).toBeGreaterThan(1);
});

// Last in the file: it stops the fake service the tests above share.
test("removing the last server: a run is still asked of the service while it answers, and interrupted only once it has stopped", async () => {
  const { w, agent } = await setup();
  const id = "abcdef0123456789abcdef0123456789";
  const running = () => rows(w, "insert into sm.runs (id, machine, action, mode, state, submitted) values ($1, 'vm-one', 'patch', 'security', 'running', true) on conflict (id) do update set state = 'running'", [id]);
  await running();
  const subject = { kind: "setting" as const, key: "servers_machines" };
  const [cur] = await w.core.settings.read(w.ws, [subject]);
  await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: [], base: cur?.rev ?? 0 }], "board");
  await call(w, agent, "server_manager_status", {});
  expect(x.seen.map((c) => c.path)).toContain(`/runs/${id}`);
  await running();
  x.stopService();
  await call(w, agent, "server_manager_status", {});
  expect(await rows(w, "select state from sm.runs")).toEqual([{ state: "interrupted" }]);
}, 120_000);
