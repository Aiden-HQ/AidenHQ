// Server manager's tools. Reads: config, status, check (live, over the service) and due (what the schedule says to run now). One
// destructive tool, `maintenance_run`, runs a patch or a reboot through the service's fixed steps; the owner's own writes re-pin a host
// key and set or clear a named private key, which go straight to the service and are never stored here.
import { createHash, randomUUID } from "node:crypto";
import { isMap, z } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import { inWindow } from "../service/src/clock.ts";
import { DEFAULTS, MACHINE_FIELDS, readMachines, type Machine } from "../service/src/config.ts";
import { proposeMachines } from "./draft.ts";
import { dueFor } from "./schedule.ts";
import { expired, rebootDue } from "./reboots.ts";
import { fleet, ok, svc } from "./service.ts";
import * as db from "./store.ts";
import { type Row } from "./store.ts";

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const arg = (input: unknown, k: string): unknown => (isMap(input) ? input[k] : undefined);

/** How long `maintenance_run` waits for the service before it answers "still running": the call's own bound less a margin, and never past a minute (well inside an attempt's lease). */
const WAIT_MARGIN_MS = 15_000;
const WAIT_MAX_MS = 60_000;
const POLL_MS = 2_000;

export function summaryOf(m: Machine): string {
  const every = m.security_minutes >= 60 && m.security_minutes % 60 === 0 ? `${m.security_minutes / 60}h` : `${m.security_minutes}m`;
  const reboot = m.reboot_policy === "auto" ? "reboots in its quiet window" : "asks before rebooting";
  const on = m.enabled ? `checks every ${every}` : "is off";
  return `${on}; weekly pass ${m.weekly_day} ${m.weekly_time}; ${reboot} (${m.quiet_start}–${m.quiet_end}); key "${m.key}".`;
}

/** The owner's own actions come from the owner's session, never an agent's attempt: a call that carries an attempt is refused, whoever it names. */
function ownerOnly(ctx: HostApi): void {
  if (ctx.call.ref) throw new Error("this action is the owner's: it is taken from the Servers page, and no agent may take it");
}

/** Bounds one slow step: a check that outlasts its share of the call's budget fails on its own, so one server never holds the rest of the fleet. */
async function bounded<T>(ms: number, what: string, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([fn(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** One machine's share of what is left of the call's budget, never more than two minutes and never less than ten seconds. */
const shareOf = (ctx: HostApi, machinesLeft: number): number => Math.max(10_000, Math.min(120_000, (ctx.call.deadline() - Date.now() - 10_000) / Math.max(1, machinesLeft)));

/** One machine's live check, recorded as its status row. Failure is a result, never a throw. */
async function checkOne(ctx: HostApi, m: Machine, refresh: boolean): Promise<Row> {
  const r = ok(await svc(ctx, "POST", "/check", { name: m.name, refresh }), `checking ${m.name}`);
  const row = isMap(r.row) ? r.row : { name: m.name, state: "failed" };
  const plan = isMap(r.plan) ? r.plan : null;
  const reboot = isMap(r.reboot) ? r.reboot : null;
  await db.putStatus(ctx.db.query, { machine: m.name, row, plan, reboot, fingerprint: str(r.fingerprint) ?? null });
  return r;
}

function shown(m: Machine, r: Row): Row {
  const row = isMap(r.row) ? r.row : {};
  const base = { name: m.name, state: row.state, distro: row.distro, pending: row.pending, security: row.security, reboot_needed: row.reboot_needed, disk: row.disk, last_check: row.updated_at };
  if (r.ok !== true) return { ...base, detail: r.detail };
  const readout = isMap(r.readout) ? r.readout : {};
  return {
    ...base, services: readout.services, fingerprint: r.fingerprint ?? null, first_pinned: r.first_pinned === true, security_note: readout.security_note,
    unattended_upgrades: readout.unattended_upgrades, holds: readout.holds, plan: r.plan, reboot: r.reboot,
  };
}

/** Applies a finished run's outcome, the pending reboot it concerns and its slot in one transaction, guarded by the run's move out of `running`: a second settle changes nothing. */
async function settle(ctx: HostApi, run: db.RunRow, outcome: Row): Promise<void> {
  await ctx.db.tx(async ({ query: q }) => {
    if (!(await db.finishRun(q, run.id, "done", outcome))) return;
    const machine = run.machine;
    const pending = str(outcome.pending_id);
    if (run.action === "reboot" && outcome.ok === true) await db.dropPending(q, machine);
    // A deferred run keeps its pending id and fingerprint and its expiry, but is offered again when the next window opens.
    else if (pending && (outcome.ok === true || outcome.refused === "deferred")) await db.notePending(q, machine, pending, { fingerprint: str(outcome.fingerprint) ?? null, reoffer: outcome.refused === "deferred" });
    if (run.slot) {
      const [kind, slot] = run.slot.split("|");
      if (kind && slot) await db.finishSlot(q, { machine, kind, slot }, outcome.ok === true, str(outcome.text)?.split("\n")[0] ?? "run finished");
    }
  });
}

/** Asks the service about every run still marked running and records the ones that finished. */
async function syncRuns(ctx: HostApi): Promise<void> {
  for (const run of await db.runningRuns(ctx.db.query)) {
    // A run still being submitted is the service's to answer after the POST returns: only a submitted run it does not know was cut off, and one never submitted is given ten minutes.
    if (!run.submitted && run.age_s < 600) continue;
    const r = await svc(ctx, "GET", `/runs/${run.id}`);
    if (r.body.state === "done" && isMap(r.body.outcome)) await settle(ctx, run, r.body.outcome);
    else if (r.body.state === "interrupted" || r.status === 404) await db.finishRun(ctx.db.query, run.id, "interrupted", null);
  }
}

/** The saved servers list (the revision the Board's save is based on), never the running service's copy, which lags a save. */
async function savedList(ctx: HostApi): Promise<unknown> {
  const got = z.record(z.string(), z.object({ value: z.unknown() }).optional()).parse(await ctx.host("settings.read", { keys: ["servers_machines"] }));
  return got.servers_machines?.value ?? [];
}

const config = async (input: unknown, ctx: HostApi): Promise<Row> => {
  const edits = arg(input, "edits");
  const draft = isMap(edits) ? edits.machines : undefined;
  // The owner's page sends its whole draft list: a list the module accepts comes back as the one settings change the Board's bar saves,
  // one it refuses comes back with its problems and no change. An agent has no draft to send.
  if (draft !== undefined) {
    ownerOnly(ctx);
    return proposeMachines(draft, await savedList(ctx), arg(edits, "discard_refused") === true);
  }
  const saved = readMachines(JSON.stringify(await savedList(ctx)));
  const f = await fleet(ctx);
  return {
    machines: saved.machines.map((m) => ({
      name: m.name,
      set: Object.fromEntries(Object.entries(m).filter(([k, v]) => k !== "name" && !(k in DEFAULTS && Reflect.get(DEFAULTS, k) === v))),
      effective: m,
      summary: summaryOf(m),
      key_set: f.keys.includes(m.key),
    })),
    defaults: DEFAULTS,
    fields: [...MACHINE_FIELDS],
    problems: saved.problems,
    keys: f.keys,
    time_zone: f.timeZone,
  };
};

const status = async (_input: unknown, ctx: HostApi): Promise<Row> => {
  await syncRuns(ctx);
  const f = await fleet(ctx);
  await db.retireStatus(ctx.db.query, f.machines.map((m) => m.name));
  const rows = new Map((await db.allStatus(ctx.db.query)).map((e) => [e.machine, e]));
  const runs = new Map((await db.lastRuns(ctx.db.query)).map((r) => [r.machine, r]));
  return {
    servers: f.machines.map((m) => {
      const e = rows.get(m.name);
      const r = e?.row ?? {};
      const run = runs.get(m.name);
      return {
        name: m.name, enabled: m.enabled, distro: r.distro ?? null, state: r.state ?? (m.enabled ? "not checked yet" : "off"), pending: r.pending ?? null, security: r.security ?? null,
        security_known: r.security_known ?? null, reboot_needed: r.reboot_needed ?? null, disk: r.disk ?? null, last_check: r.updated_at ?? null,
        ...(r.fingerprint ? { fingerprint: r.fingerprint } : {}),
        last_run: run ? { action: run.action, mode: run.mode, state: run.state, ok: run.outcome?.ok ?? null, finished_at: run.finished_at, text: str(run.outcome?.text)?.slice(0, 1500) ?? null } : null,
      };
    }),
  };
};

const check = async (input: unknown, ctx: HostApi): Promise<Row> => {
  const name = str(arg(input, "name"));
  const f = await fleet(ctx);
  const list = f.machines.filter((m) => m.enabled && (!name || m.name === name));
  if (name && !list.length) return { problem: `no enabled machine called ${name}` };
  const checked: Row[] = [];
  for (const [i, m] of list.entries()) {
    try {
      checked.push(shown(m, await bounded(shareOf(ctx, list.length - i), `checking ${m.name}`, () => checkOne(ctx, m, false))));
    } catch (e) {
      checked.push({ name: m.name, state: "failed", detail: e instanceof Error ? e.message.slice(0, 300) : "the check failed" });
    }
  }
  return { checked };
};

// What the schedule says to do now, as items the agent acts on. Each due slot is written before it is offered and finished after its run.
const due = async (_input: unknown, ctx: HostApi): Promise<Row> => {
  const q = ctx.db.query;
  await syncRuns(ctx);
  await db.tidySlots(q);
  const f = await fleet(ctx);
  const now = new Date();
  const items: Row[] = [];
  const notes: string[] = [];
  const listed = f.machines.filter((m) => m.enabled);
  for (const [i, m] of listed.entries()) {
    await db.markSeen(q, m.name);
    const slot = dueFor(m, now, f.timeZone, await db.slotsOf(q, m.name));
    const inWin = inWindow(m.quiet_start, m.quiet_end, now, f.timeZone);
    // A security slot already checked while the window was shut stays due, and is not checked again until the window opens.
    const waiting = slot ? await db.slotWaiting(q, slot) : false;
    const claimed = slot && !(waiting && !inWin) ? await (waiting ? db.resumeSlot(q, slot) : db.startSlot(q, slot)) : false;
    if (slot && claimed) {
      const prior = (await db.allStatus(q)).find((e) => e.machine === m.name)?.row.state;
      let r: Row;
      try {
        r = await bounded(shareOf(ctx, listed.length - i), `the scheduled check of ${m.name}`, () => checkOne(ctx, m, true));
      } catch (e) {
        // One server's slow or failing refresh does not stop the fleet or strand its slot: the slot is released and tried again next tick.
        await db.releaseSlot(q, slot);
        notes.push(`${m.name}: the scheduled check did not finish: ${e instanceof Error ? e.message.slice(0, 200) : "it failed"}.`);
        continue;
      }
      const row = isMap(r.row) ? r.row : {};
      if (r.ok !== true) {
        // A weekly pass is tried again next tick; an hourly slot just waits for the next. A new failure is told once.
        if (slot.kind === "full") await db.releaseSlot(q, slot);
        else await db.finishSlot(q, slot, false, `check failed: ${String(row.state)}`);
        if (prior !== row.state) notes.push(`${m.name}: the scheduled check failed (${String(row.state)}): ${String(r.detail ?? "").slice(0, 300)}`);
      } else {
        const readout = isMap(r.readout) ? r.readout : {};
        const planned = isMap(r.plan) ? r.plan[slot.kind] : undefined;
        const plan: Row = isMap(planned) ? planned : {};
        const count = typeof plan.count === "number" ? plan.count : 0;
        const why = !count ? "nothing to install" : readout.unattended_upgrades === true ? "unattended-upgrades patches this host" : "";
        if (why) await db.finishSlot(q, slot, true, `checked: ${why}`);
        else if (slot.kind === "security" && !inWin) await db.waitSlot(q, slot);
        else if (typeof r.fingerprint !== "string") await db.finishSlot(q, slot, false, "checked: the host presented no key to bind a run to");
        else items.push({ action: "maintenance_run", machine: m.name, run: { machine: m.name, action: "patch", mode: slot.kind, hash: plan.hash, fingerprint: r.fingerprint, slot: `${slot.kind}|${slot.slot}` }, count });
      }
    }
    const p = await db.pendingReboot(q, m.name);
    if (!p) continue;
    if (expired(p, now)) {
      await db.dropPending(q, m.name);
      notes.push(`${m.name}: a pending reboot noted ${p.noted_at.toISOString()} is older than 12 hours and was dropped, not held.`);
    } else if (!p.offered && m.reboot_policy === "ask") {
      await db.markOffered(q, m.name);
      notes.push(`${m.name}: a reboot is pending and this machine asks before it reboots: tell the owner, who reboots it from the Servers page.`);
    } else {
      const id = rebootDue(m, p, now, f.timeZone);
      const fingerprint = p.fingerprint ?? (await db.allStatus(q)).find((e) => e.machine === m.name)?.fingerprint ?? null;
      if (id && fingerprint) {
        await db.markOffered(q, m.name);
        items.push({ action: "maintenance_run", machine: m.name, run: { machine: m.name, action: "reboot", pending_id: id, fingerprint } });
      }
    }
  }
  return { due: items, notes, time_zone: f.timeZone };
};

const maintenanceRun = async (input: unknown, ctx: HostApi): Promise<Row> => {
  const machine = str(arg(input, "machine"));
  const action = arg(input, "action");
  const mode = str(arg(input, "mode"));
  if (!machine) throw new Error("machine names the server");
  if (action !== "patch" && action !== "reboot") throw new Error("action is patch or reboot");
  if (!str(arg(input, "fingerprint"))) throw new Error("fingerprint is the host key a check showed");
  if (action === "patch" && (!mode || !str(arg(input, "hash")))) throw new Error("a patch names its mode and the package-set hash a check showed");
  if (action === "reboot" && !str(arg(input, "pending_id"))) throw new Error("a reboot names the pending id a check showed");
  // A machine set to ask before it reboots reboots only from the owner's own press on the Servers page, never an agent's run.
  if (action === "reboot" && ctx.call.ref && (await fleet(ctx)).machines.find((m) => m.name === machine)?.reboot_policy === "ask") {
    throw new Error(`${machine} asks before it reboots: tell the owner that a reboot is pending; they reboot it from the Servers page`);
  }
  // The fingerprint and hash the caller holds came from a check of the running service's host. A saved edit the service has not applied yet
  // (an address, user, port or key, or the server's removal) means the service's host is not the one the settings name, so the run waits until it has loaded it.
  const saved = readMachines(JSON.stringify(await savedList(ctx))).machines.find((m) => m.name === machine);
  const running = (await fleet(ctx)).machines.find((m) => m.name === machine);
  if (running && (!saved || JSON.stringify(Object.entries(saved).sort()) !== JSON.stringify(Object.entries(running).sort()))) {
    throw new Error(`${machine}'s saved settings are not applied to the SSH service yet: wait for the apply, check it again, then run`);
  }
  const slot = str(arg(input, "slot")) ?? null;
  const q = ctx.db.query;
  // The run's identity is the write's effect key: asked again after a restart it is the same run, never a second one.
  const id = createHash("sha256").update(ctx.call.effectKey ?? randomUUID()).digest("hex").slice(0, 32);
  const body = {
    id, machine, action,
    ...(action === "patch" ? { mode } : {}),
    ...(str(arg(input, "hash")) ? { hash: str(arg(input, "hash")) } : {}),
    ...(str(arg(input, "fingerprint")) ? { fingerprint: str(arg(input, "fingerprint")) } : {}),
    ...(str(arg(input, "pending_id")) ? { pending_id: str(arg(input, "pending_id")) } : {}),
    // An agent's security patch installs only inside the quiet window, whatever slot it names; the owner's own action (no attempt) is not held to it.
    ...(ctx.call.ref && action === "patch" && mode === "security" ? { windowed: true } : {}),
  };
  await db.putRun(q, { id, machine, action, mode: action === "patch" ? (mode ?? null) : null, slot });
  let r = ok(await svc(ctx, "POST", "/runs", body), `starting the ${action} on ${machine}`);
  await db.markSubmitted(q, id);
  const pollBound = Math.min(ctx.call.deadline() - WAIT_MARGIN_MS, Date.now() + WAIT_MAX_MS);
  while (r.state === "running" && Date.now() + POLL_MS < pollBound) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    r = ok(await svc(ctx, "GET", `/runs/${id}`), `reading the run on ${machine}`);
  }
  const run = await db.getRun(q, id);
  if (r.state === "done" && isMap(r.outcome) && run) {
    await settle(ctx, run, r.outcome);
    return r.outcome;
  }
  if (r.state === "interrupted" && run) await db.finishRun(q, id, "interrupted", null);
  return { ok: false, state: r.state, machine, action, text: r.state === "interrupted" ? `${machine}: the run was cut off before it finished (the service restarted); check the machine before asking again.` : `${machine}: the ${action} is still running; server_manager_status shows its outcome when it finishes.` };
};

const hostKeyReset = async (input: unknown, ctx: HostApi): Promise<Row> => {
  ownerOnly(ctx);
  const machine = str(arg(input, "machine"));
  const fingerprint = str(arg(input, "fingerprint"));
  if (!machine || !fingerprint) throw new Error("machine and fingerprint are both needed");
  const r = ok(await svc(ctx, "POST", "/repin", { machine, fingerprint }), `re-pinning ${machine}`);
  await db.markPinned(ctx.db.query, machine);
  return { machine, repinned: r.fingerprint, note: "The next check reads the host over this pin." };
};

const keySet = async (input: unknown, ctx: HostApi): Promise<Row> => {
  ownerOnly(ctx);
  const key = str(arg(input, "key"));
  const value = str(arg(input, "private_key"));
  if (!key || !value) throw new Error("key (its name) and private_key are both needed");
  // The value goes straight to the service's key file: it is not stored, logged or returned here.
  ok(await svc(ctx, "PUT", `/keys/${encodeURIComponent(key)}`, value), `setting the key ${key}`);
  return { key, set: true };
};

const keyClear = async (input: unknown, ctx: HostApi): Promise<Row> => {
  ownerOnly(ctx);
  const key = str(arg(input, "key"));
  if (!key) throw new Error("key names the key to clear");
  ok(await svc(ctx, "DELETE", `/keys/${encodeURIComponent(key)}`), `clearing the key ${key}`);
  return { key, set: false };
};

export const serverManagerTools = {
  server_manager_config: config,
  server_manager_status: status,
  server_manager_check: check,
  server_manager_due: due,
  maintenance_run: maintenanceRun,
  server_manager_host_key_reset: hostKeyReset,
  server_manager_key_set: keySet,
  server_manager_key_clear: keyClear,
};
