// The service's whole surface: a small fixed HTTP API, reached only by the module's worker. It checks one machine, runs one fixed
// maintenance step set (a patch or a reboot), re-pins or resets a host key, and sets or clears a named private key file. Every field
// of every request is checked against a closed list, and no request carries a command: the argument lists that reach a host are
// constants of apt.ts, status.ts and reboot.ts.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detect, exactList, listHash, parseOsRelease, UPDATE_ARGV, word } from "./apt.ts";
import { inWindow } from "./clock.ts";
import { readMachines, savedUsersOfKey, type Machine } from "./config.ts";
import { runPatch, StalePatch, type PatchOutcome } from "./execute.ts";
import { KeyFiles, KEY_NAME } from "./keys.ts";
import { pendingId, readRebootState, rebootAndProve, RebootLocked } from "./reboot.ts";
import { READ, readHost, rowOf, stateOfError, type Checked } from "./status.ts";
import { repin, TIMEOUTS, withConnection, type SshMachine, type Transport } from "./ssh.ts";

export type Reply = { status: number; body: unknown };
export interface ApiDeps {
  /** settings.servers_machines as the container was started with it: a JSON list. */
  machines: () => string;
  keys: KeyFiles;
  /** The owner's timezone: the quiet window is read in it, never in the container's. */
  timeZone: () => string;
  transport: Transport;
  stateDir: string;
  log: (msg: string, f?: Record<string, unknown>) => void;
}

type Dict = Record<string, unknown>;
const isMap = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
const reply = (status: number, body: unknown): Reply => ({ status, body });
const bad = (error: string): Reply => reply(400, { error });

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RUN_ID = /^[A-Za-z0-9_-]{8,64}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
const RUN_KEEP_MS = 30 * 86_400_000;

const targetOf = (m: Machine): SshMachine => ({ name: m.name, address: m.address, port: m.port, user: m.user, key: m.key, expected_fingerprint: m.expected_fingerprint });

/** The fields a request may carry; any other is refused, so a command can never ride along. */
function onlyFields(body: Dict, allowed: string[]): string | undefined {
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  return extra === undefined ? undefined : `unknown field ${extra}: this service takes only its fixed fields, never a command`;
}

function parseBody(text: string): Dict | undefined {
  try {
    const v: unknown = text.trim() ? JSON.parse(text) : {};
    return isMap(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

interface RunOutcome {
  ok: boolean;
  action: "patch" | "reboot";
  machine: string;
  text: string;
  /** Why the run did not go ahead, as a code: host-key-changed, stale, deferred, pending-changed, unsupported, low_disk, … */
  refused?: string;
  fingerprint?: string;
  installed?: string[];
  stopped?: string[];
  reboot_needed?: boolean;
  /** After a patch that needs a reboot: the id a reboot run must name. */
  pending_id?: string;
}

function patchText(o: PatchOutcome): string {
  const lines = [`${o.machine}: ${o.detail ?? "the patch run stopped"}`];
  lines.push(`Pinned host key ${o.fingerprint}. Mode ${o.mode}; package-set hash ${o.hash.slice(0, 12)}…`);
  if (o.stopped.length) lines.push(`STOPPED, not restarted: ${o.stopped.join(", ")}`);
  if (o.restarted.length) lines.push(`Restarted by a maintainer script: ${o.restarted.join(", ")}`);
  if (o.held.length) lines.push(`Held, not upgraded: ${o.held.join(", ")}`);
  if (o.ok) lines.push(`Reboot needed: ${o.reboot_needed ? "yes" : "no"}. Boot ID ${o.boot_id_before.slice(0, 8)}… → ${o.boot_id_after.slice(0, 8)}….`);
  return lines.join("\n");
}

const hostKeyRefusal = (action: "patch" | "reboot", m: Machine, asked: string, seen: string): RunOutcome => ({
  ok: false, action, machine: m.name, refused: "host-key-changed", fingerprint: seen,
  text: `${m.name}: this ${action} named host key ${asked}, and the host presented ${seen}: nothing ran. Only the owner's re-pin gets past it.`,
});

export function createApi(d: ApiDeps): (method: string, path: string, body: string) => Promise<Reply> {
  const runsDir = join(d.stateDir, "runs");
  const active = new Set<string>();
  // One run per machine at a time: a patch and a reboot on one host must not overlap (dpkg lock, boot ID race). A second run waits, then re-derives everything.
  const queues = new Map<string, Promise<unknown>>();
  const oneAtATime = <T>(machine: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(machine) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail: Promise<unknown> = next.then(() => undefined, () => undefined);
    queues.set(machine, tail);
    void tail.then(() => { if (queues.get(machine) === tail) queues.delete(machine); });
    return next;
  };

  const runFile = (id: string) => join(runsDir, `${id}.json`);
  const save = (id: string, v: Dict) => {
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    const tmp = join(runsDir, `.${id}.tmp`);
    writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
    renameSync(tmp, runFile(id));
  };
  const load = (id: string): Dict | undefined => {
    try {
      const v: unknown = JSON.parse(readFileSync(runFile(id), "utf8"));
      return isMap(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const prune = () => {
    try {
      for (const f of readdirSync(runsDir)) {
        const p = join(runsDir, f);
        if (Date.now() - statSync(p).mtimeMs > RUN_KEEP_MS) rmSync(p, { force: true });
      }
    } catch {
      // no runs directory yet: nothing to prune
    }
  };

  const machineOf = (name: unknown): Machine | undefined => readMachines(d.machines()).machines.find((m) => m.name === name);

  /** The one read pass: what the machine looks like, the set each mode would install (with its hash), and the reboot that is pending. Failure is a result: an unreachable host or a changed key records that state. */
  async function check(m: Machine, refresh: boolean): Promise<Dict> {
    const at = new Date().toISOString();
    try {
      const out = await withConnection(d.transport, targetOf(m), d.keys.keysFor(m.key), async (c, pin) => {
        // Only on a supported host: an unsupported one is reported as such by the read, never as a failed refresh.
        if (refresh && !("unsupported" in detect(parseOsRelease((await c.exec([...READ.osRelease])).stdout)))) await c.exec([...UPDATE_ARGV], TIMEOUTS.lock);
        const checked: Checked = await readHost(c, pin);
        const pending = checked.ok && checked.readout.reboot_needed ? pendingId(await readRebootState(c)) : null;
        return { checked, pending };
      });
      const row = rowOf(m, out.checked, at);
      if (!out.checked.ok) return { ok: false, row, state: out.checked.state, detail: out.checked.detail };
      const r = out.checked.readout;
      const plan = (mode: "security" | "full") => {
        const list = exactList(r.upgradable, r.security, mode);
        return { count: list.length, hash: listHash(list.map(word)) };
      };
      return {
        ok: true, row, readout: r, fingerprint: out.checked.fingerprint ?? null, first_pinned: out.checked.first_pinned === true,
        plan: { security: plan("security"), full: plan("full") }, reboot: { needed: r.reboot_needed, pending_id: out.pending },
      };
    } catch (e) {
      const failed = stateOfError(e);
      return { ok: false, row: rowOf(m, { ok: false, ...failed }, at), state: failed.state, detail: failed.detail };
    }
  }

  /** A patch names the package set and host key it was shown (`hash`, `fingerprint`); a reboot names the pending state and host key (`pending_id`, `fingerprint`). `windowed`: a scheduled security patch, which installs only inside the quiet window. */
  type RunReq = { id: string; machine: string; action: "patch" | "reboot"; mode?: "security" | "full"; hash?: string; fingerprint: string; pending_id?: string; windowed: boolean };

  async function patch(m: Machine, q: RunReq): Promise<RunOutcome> {
    const mode = q.mode ?? "security";
    try {
      return await withConnection(d.transport, targetOf(m), d.keys.keysFor(m.key), async (c, pin) => {
        // A pin that changed since the caller read the host is a different identity: an older approval never patches the host behind a new key.
        if (q.fingerprint !== pin.fingerprint) return hostKeyRefusal("patch", m, q.fingerprint, pin.fingerprint);
        // A scheduled security patch installs only inside the quiet window, judged now and not when it was offered.
        if (q.windowed && mode === "security" && !inWindow(m.quiet_start, m.quiet_end, new Date(), d.timeZone())) {
          return { ok: false, action: "patch" as const, machine: m.name, refused: "deferred", fingerprint: pin.fingerprint, text: `${m.name}: outside its quiet window ${m.quiet_start}–${m.quiet_end} (${d.timeZone()}): the security patch is deferred, and nothing on the host was touched.` };
        }
        const windowOpen = () => inWindow(m.quiet_start, m.quiet_end, new Date(), d.timeZone());
        const out = await runPatch(c, m, { mode, fingerprint: pin.fingerprint, ...(q.hash ? { hash: q.hash } : {}), ...(q.windowed && mode === "security" ? { windowOpen } : {}) });
        // A failed read of the reboot state is a note on a patch that did install, not a failed patch.
        const pending = out.ok && out.reboot_needed ? await readRebootState(c).then(pendingId, () => undefined) : undefined;
        return {
          ok: out.ok, action: "patch" as const, machine: m.name, text: patchText(out), fingerprint: out.fingerprint, installed: out.installed.map(word),
          stopped: out.stopped, reboot_needed: out.reboot_needed, ...(pending ? { pending_id: pending } : {}), ...(out.refused ? { refused: out.refused } : {}),
        };
      });
    } catch (e) {
      if (e instanceof StalePatch) {
        return { ok: false, action: "patch", machine: m.name, refused: "stale", text: `${e.message} (hash ${e.actual.slice(0, 12)}…): nothing was installed. Check the machine again and ask for the set it shows now.` };
      }
      const { state, detail } = stateOfError(e);
      return { ok: false, action: "patch", machine: m.name, refused: state, text: `${m.name}: ${detail}` };
    }
  }

  async function reboot(m: Machine, q: RunReq): Promise<RunOutcome> {
    const zone = d.timeZone();
    const window = { start: m.quiet_start, end: m.quiet_end };
    const refuse = (refused: string, text: string): RunOutcome => ({ ok: false, action: "reboot", machine: m.name, refused, text: `${m.name}: ${text}` });
    try {
      return await withConnection(d.transport, targetOf(m), d.keys.keysFor(m.key), async (c, pin) => {
        if (q.fingerprint !== pin.fingerprint) return hostKeyRefusal("reboot", m, q.fingerprint, pin.fingerprint);
        // State is read first and the clock sampled after, so the window is judged by a time taken once the reads are done. The final read takes the dpkg lock non-blocking: an active package writer is a refusal.
        let st: Awaited<ReturnType<typeof readRebootState>>;
        try {
          st = await readRebootState(c, { lock: true });
        } catch (e) {
          if (!(e instanceof RebootLocked)) throw e;
          return refuse("package-manager-busy", `${e.message}; nothing was rebooted.`);
        }
        const now = new Date();
        const id = pendingId(st);
        if (q.pending_id !== id) return refuse("pending-changed", `this reboot was asked for against another pending state (what the host needs now hashes to ${id.slice(0, 12)}…, the request to ${(q.pending_id ?? "").slice(0, 12)}…): nothing was rebooted.`);
        // Outside the window nothing on the host is touched: the reboot waits for the next one.
        if (!inWindow(window.start, window.end, now, zone)) return { ...refuse("deferred", `outside its quiet window ${window.start}–${window.end} (${zone}): the reboot is deferred to the next window, and nothing on the host was touched.`), pending_id: id, fingerprint: pin.fingerprint };
        const r = await rebootAndProve(c, { before: st.boot_id, window, timeZone: zone, at: now });
        if (!r.ok) return refuse(/held the dpkg lock/.test(r.reason) ? "package-manager-busy" : "reboot-not-proven", r.reason);
        return { ok: true, action: "reboot", machine: m.name, fingerprint: pin.fingerprint, text: `${m.name} rebooted inside its quiet window ${window.start}–${window.end}: the boot ID changed from ${st.boot_id.slice(0, 8)}… to ${r.boot_id_after.slice(0, 8)}…, which is the proof.` };
      });
    } catch (e) {
      const { state, detail } = stateOfError(e);
      return refuse(state, detail);
    }
  }

  function startRun(m: Machine, q: RunReq): Reply {
    const seen = load(q.id);
    if (seen) {
      // A run this process is not running and that never finished was cut off (a restart): it is reported as such, never run again behind the caller's back.
      if (seen.state === "running" && !active.has(q.id)) return reply(200, { id: q.id, state: "interrupted" });
      return reply(200, seen);
    }
    active.add(q.id);
    save(q.id, { id: q.id, state: "running", machine: m.name, action: q.action, started_at: new Date().toISOString() });
    void oneAtATime(m.name, () => (q.action === "patch" ? patch(m, q) : reboot(m, q)))
      .catch((e: unknown): RunOutcome => ({ ok: false, action: q.action, machine: m.name, refused: "failed", text: `${m.name}: ${e instanceof Error ? e.message.slice(0, 300) : "the run failed"}` }))
      .then((outcome) => {
        save(q.id, { id: q.id, state: "done", machine: m.name, action: q.action, finished_at: new Date().toISOString(), outcome });
        active.delete(q.id);
        d.log("a maintenance run finished", { machine: m.name, action: q.action, ok: outcome.ok, refused: outcome.refused ?? null });
      });
    return reply(202, { id: q.id, state: "running" });
  }

  function runRequest(body: Dict): RunReq | Reply {
    const extra = onlyFields(body, ["id", "machine", "action", "mode", "hash", "fingerprint", "pending_id", "windowed"]);
    if (extra) return bad(extra);
    const { id, machine, action, mode, hash, fingerprint, pending_id, windowed } = body;
    if (typeof id !== "string" || !RUN_ID.test(id)) return bad("id is 8 to 64 letters, digits, - and _");
    if (typeof machine !== "string" || !NAME.test(machine)) return bad("machine is a machine name");
    if (action !== "patch" && action !== "reboot") return bad("action is patch or reboot");
    if (action === "patch" && mode !== "security" && mode !== "full") return bad("a patch names its mode: security or full");
    if (action === "reboot" && mode !== undefined) return bad("a reboot takes no mode");
    if (action === "patch" && hash === undefined) return bad("a patch names the package-set hash a check showed");
    if (action === "reboot" && pending_id === undefined) return bad("a reboot names the pending id a check showed");
    if (typeof fingerprint !== "string") return bad("a run names the host-key fingerprint a check showed");
    if (windowed !== undefined && typeof windowed !== "boolean") return bad("windowed is true or false");
    if (windowed === true && !(action === "patch" && mode === "security")) return bad("only a security patch is windowed");
    if (hash !== undefined && (typeof hash !== "string" || !HASH.test(hash))) return bad("hash is a package-set hash from a check");
    if (hash !== undefined && action !== "patch") return bad("only a patch names a package-set hash");
    if (!FINGERPRINT.test(fingerprint)) return bad("fingerprint is SHA256:<43 characters>");
    if (pending_id !== undefined && (typeof pending_id !== "string" || !HASH.test(pending_id))) return bad("pending_id is a pending-reboot id from a check");
    if (pending_id !== undefined && action !== "reboot") return bad("only a reboot names a pending id");
    return {
      id, machine, action, fingerprint, windowed: windowed === true,
      ...(mode === "security" || mode === "full" ? { mode } : {}),
      ...(typeof hash === "string" ? { hash } : {}), ...(typeof pending_id === "string" ? { pending_id } : {}),
    };
  }

  prune();

  return async (method, path, text) => {
    const url = new URL(path, "http://service");
    const p = url.pathname;
    if (method === "GET" && p === "/healthz") return reply(200, { ok: true });
    if (method === "GET" && p === "/machines") {
      const { machines, problems } = readMachines(d.machines());
      return reply(200, { machines, problems, keys: d.keys.names(), time_zone: d.timeZone() });
    }
    const keyName = /^\/keys\/([^/]+)$/.exec(p)?.[1];
    if (keyName !== undefined) {
      if (!KEY_NAME.test(keyName)) return bad("a key name is lowercase letters, digits, _ and -, up to 63 characters");
      if (method === "PUT") {
        try {
          d.keys.set(keyName, text);
        } catch (e) {
          return bad(e instanceof Error ? e.message : "that is not a usable key");
        }
        return reply(200, { key: keyName, set: true });
      }
      if (method === "DELETE") {
        // A key a machine still names is not removed: a clear cannot be undone, and the machine would stop answering.
        const used = savedUsersOfKey(d.machines(), keyName);
        if (used.length) return reply(409, { error: `the key ${keyName} is still used by ${used.join(", ")}: change ${used.length === 1 ? "that machine's key" : "those machines' keys"} first` });
        d.keys.clear(keyName);
        return reply(200, { key: keyName, set: false });
      }
      return reply(405, { error: "a key is set (PUT) or cleared (DELETE)" });
    }
    if (method !== "POST" && method !== "GET") return reply(405, { error: "not a route of this service" });
    if (method === "POST" && (p === "/check" || p === "/runs" || p === "/repin")) {
      const body = parseBody(text);
      if (!body) return bad("the body is a JSON object");
      if (p === "/check") {
        const extra = onlyFields(body, ["name", "refresh"]);
        if (extra) return bad(extra);
        if (body.refresh !== undefined && typeof body.refresh !== "boolean") return bad("refresh is true or false");
        const m = machineOf(body.name);
        if (!m?.enabled) return reply(404, { error: `no enabled machine called ${String(body.name)}` });
        return reply(200, await check(m, body.refresh === true));
      }
      if (p === "/runs") {
        const q = runRequest(body);
        if ("status" in q) return q;
        const m = machineOf(q.machine);
        if (!m) return reply(404, { error: `no machine called ${q.machine}` });
        // A machine switched off is not touched: off means off.
        if (!m.enabled) return reply(409, { error: `${m.name} is switched off: turn it on before running anything on it` });
        return startRun(m, q);
      }
      const extra = onlyFields(body, ["machine", "fingerprint"]);
      if (extra) return bad(extra);
      if (typeof body.fingerprint !== "string" || !FINGERPRINT.test(body.fingerprint)) return bad("fingerprint is SHA256:<43 characters>");
      const m = machineOf(body.machine);
      if (!m) return reply(404, { error: `no machine called ${String(body.machine)}` });
      try {
        return reply(200, await repin(d.transport, targetOf(m), body.fingerprint));
      } catch (e) {
        return reply(409, { error: e instanceof Error ? e.message : "the host key was not re-pinned" });
      }
    }
    const runId = /^\/runs\/([A-Za-z0-9_-]{8,64})$/.exec(p)?.[1];
    if (method === "GET" && runId !== undefined) {
      const r = load(runId);
      if (!r) return reply(404, { error: "no such run" });
      if (r.state === "running" && !active.has(runId)) return reply(200, { id: runId, state: "interrupted" });
      return reply(200, r);
    }
    return reply(404, { error: "not a route of this service" });
  };
}
