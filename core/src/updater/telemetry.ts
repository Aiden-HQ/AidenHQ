// The updater's product telemetry (docs/operations/telemetry.md): its install identity, the owner's consent, a durable journal of
// typed events and the one bounded drain that sends it. Events are built from closed state only (never `why`, paths or URLs). The
// journal's own flock serializes every updater process's writes; HTTP always runs outside it, so a dead endpoint never holds a run.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TelemetryHost, backoffMs, chunk, envOff, envOn, eventId, send, validEvents, wireRelease, type TelemetryEvent } from "../kinds/telemetry.ts";
import { InFlight, type UpdaterState, interruption, phaseSeconds, runningOf, settled } from "./decide.ts";
import { writeWhole } from "./durable.ts";
import { UsageSnapshot } from "./host-usage.ts";
import type { hostReadings } from "./telemetry-host.ts";
import { Busy, holdLock } from "./state.ts";

type Env = Record<string, string | undefined>;
type HostEnv = z.infer<typeof TelemetryHost.shape.env>;
type Outcome = Extract<TelemetryEvent, { kind: "update.outcome" }>;

const Identity = z.object({ install_id: z.uuid(), machine: z.string(), created_at: z.string(), env_off: z.boolean(), host_kind: z.enum(["server", "mac-vm", "test"]) });
type Identity = z.infer<typeof Identity>;

const Journal = z.object({
  events: z.array(z.unknown()).default([]),
  /** Events this install knows it dropped and has not yet reported. */
  lost: z.number().int().min(0).default(0),
  /** When the unreported loss began: the pending gap's id derives from it, stable until a send acknowledges it, so a resend dedupes. */
  gap: z.object({ at: z.string() }).nullable().default(null),
  /** The last acknowledged ids, so a re-journaled outcome (a resume) is never queued again. */
  sent: z.array(z.string()).default([]),
  failures: z.number().int().min(0).default(0),
  next_at: z.number().nullable().default(null),
  last: z.object({ at: z.string(), ok: z.boolean() }).nullable().default(null),
  /** Nothing that happened before this is queued: set whenever telemetry is seen off and on every consent change. */
  boundary: z.string().nullable().default(null),
  /** The UTC day the last `host.daily` was queued. */
  daily: z.string().nullable().default(null),
  /** The UTC hour the last `host.health` described. */
  health: z.string().nullable().default(null),
  /** The last `host.usage` reading's counters; cleared with what waits, so no average spans a time telemetry was off. */
  usage: UsageSnapshot.nullable().default(null).catch(null),
  /** The owner's setting as the last settings push carried it: the gate's one source (config.json's value only until a push records one). */
  consent: z.boolean().nullable().default(null),
  /** The owner's last consent change the kernel named (an opaque token): a new one is a boundary even when the value is the same. */
  cut: z.string().nullable().default(null),
});
type Journal = Omit<z.infer<typeof Journal>, "events"> & { events: TelemetryEvent[] };

const CAP = 1_000;
const SENT_KEPT = 500;
const LOCK_WAIT_MS = 10_000;
const DAY_MS = 86_400_000;
const MAX_S = 86_400 * 366;

/** What telemetry reads from the host; each is injectable so tests never touch the real machine. */
type TelemetryDeps = {
  dir: string;
  /** This process's environment: an opt-out in it is recorded sticky in telemetry.json; only `AIDENHQ_TELEMETRY=on` clears it. */
  env: Env;
  now: () => number;
  fetch: typeof fetch;
  url?: string;
  timeoutMs?: number;
  /** A host file's text, or null when it cannot be read. */
  readFile: (path: string) => string | null;
  arch: string;
  /** `docker version`'s server version, or null; bounded by its caller (wire.ts gives it 10 s). */
  docker: () => Promise<string | null>;
  exposure: () => string | null;
  /** config.json: the timezone, the auto-update switch and the stored telemetry setting. */
  /** config.json: `revision` is empty until the kernel first pushed the owner's settings. */
  settings: () => { timezone: string; auto_update: boolean; telemetry: boolean; revision: string };
  state: () => Promise<UpdaterState | null>;
  retryPending: () => Promise<boolean>;
  available: () => string | null;
  /** This hour's `host.health` and `host.usage` (telemetry-host.ts). */
  hostReadings?: (prev: UsageSnapshot | null) => Promise<Awaited<ReturnType<typeof hostReadings>>>;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The machine this file was written on, hashed: a copied disk on another machine re-rolls the install id. Never the raw value. */
function machineKey(read: (p: string) => string | null): string {
  for (const p of ["/sys/class/dmi/id/product_uuid", "/etc/machine-id"]) {
    const v = read(p)?.trim();
    if (v) return sha256(v);
  }
  return "unknown";
}

const clampInt = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

function osOf(text: string | null): Pick<HostEnv, "os" | "os_major"> {
  const field = (k: string) => new RegExp(`^${k}=["']?([^"'\\n]*)`, "m").exec(text ?? "")?.[1]?.trim() ?? "";
  const id = field("ID");
  const major = Number.parseInt(field("VERSION_ID"), 10);
  return { os: id === "ubuntu" || id === "debian" ? id : "other", os_major: Number.isInteger(major) && major >= 0 && major <= 99 ? major : null };
}

function tzOffset(tz: string, at: Date): number {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC", timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
    const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
    if (!m) return 0;
    const min = Number(m[2]) * 60 + Number(m[3] ?? 0);
    return clampInt(m[1] === "-" ? -min : min, -720, 840);
  } catch {
    return 0;
  }
}

const REVERT = new Set(["rollback", "restored", "reverting"]);
const IN_FLIGHT = new Set<string>(InFlight.options);

/** The step whose failure ended the run: a run that reverted records the revert as `last`, so the step before the revert is read. */
function failedStep(s: Extract<UpdaterState, { last: unknown }>): Outcome["failed_step"] {
  const order = Object.entries(s.phases ?? {}).sort((a, b) => Date.parse(a[1]) - Date.parse(b[1])).map(([p]) => p);
  const back = order.findIndex((p) => REVERT.has(p));
  if (back <= 0) return s.last;
  const before = InFlight.safeParse(order[back - 1]);
  return before.success ? before.data : s.last;
}

function errorClass(step: Outcome["failed_step"], s: UpdaterState): Outcome["error_class"] {
  switch (step) {
    case "preflight":
      return "disk";
    case "pulled":
      return "network";
    case "migrated":
      return "migrate";
    case "started":
    case "prepared":
    case "reopening":
      return "health";
    case "draining":
      return "timeout";
    case "stopped":
      return s.stops?.some((x) => x.code === 137) ? "timeout" : "other";
    default:
      return "other";
  }
}

const TRIGGER = { kernel: "update_now", install: "install", cli: "cli" } as const;

/** A settled run as `update.outcome`, from closed state fields only; null for an unsettled run or a target outside the release line. */
function outcomeEvent(s: UpdaterState): Outcome | null {
  const to = wireRelease(s.to.release);
  if (!to || !settled(s)) return null;
  const end = s.phase === "good" ? { outcome: s.phase, step: null } : s.phase === "failed" || s.phase === "failed_forward" || s.phase === "failed_hard" ? { outcome: s.phase, step: failedStep(s) } : null;
  if (!end) return null;
  const secs = phaseSeconds(s, s.at);
  const phase_s: Outcome["phase_s"] = {};
  for (const [k, v] of Object.entries(secs)) {
    const p = k === "good" ? "good" : IN_FLIGHT.has(k) ? InFlight.parse(k) : null;
    if (p) phase_s[p] = clampInt(v, 0, MAX_S);
  }
  const dark = interruption(s).board ?? secs.dark;
  const phases = s.phases ?? {};
  return {
    kind: "update.outcome",
    id: eventId(["update.outcome", s.attempt, s.phase]),
    at: s.at,
    from: wireRelease(s.from?.release),
    to,
    trigger: s.origin === "kernel" && s.nightly ? "night" : TRIGGER[s.origin],
    outcome: end.outcome,
    failed_step: end.step,
    error_class: end.outcome === "good" ? null : errorClass(end.step, s),
    rolled_back: "rollback" in phases,
    phase_s,
    dark_s: dark === undefined ? null : clampInt(dark, 0, MAX_S),
    killed_at_grace: s.stops?.some((x) => x.code === 137) ?? false,
    dumped: s.dumped,
    migrated: "migrated" in phases,
  };
}

export function productTelemetry(d: TelemetryDeps) {
  const idPath = join(d.dir, "telemetry.json");
  const jPath = join(d.dir, "telemetry-journal.json");
  const iso = () => new Date(d.now()).toISOString();
  const readJson = (path: string): unknown => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
      // A torn or foreign file starts over (an identity re-mints, a journal is empty): telemetry never stops the updater.
      console.error(`updater: ${path} is unreadable, starting it over:`, e);
      return null;
    }
  };
  const readIdentity = (): Identity | null => {
    const p = Identity.safeParse(readJson(idPath));
    return p.success ? p.data : null;
  };
  const readJournal = (): Journal => {
    const p = Journal.safeParse(readJson(jPath) ?? {});
    const raw = p.success ? p.data : Journal.parse({});
    // An event this contract no longer accepts (an older updater's) is dropped and counted, never sent to be refused.
    const ok = validEvents(raw.events);
    const j: Journal = { ...raw, events: ok.events };
    lose(j, ok.invalid);
    return j;
  };
  const save = (path: string, v: unknown) => writeWhole(path, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });

  // Whole read-modify-write cycles, synchronous inside, under flock(2) on telemetry.lock: every updater process (serve, an update
  // unit, the installer) takes turns, and nothing awaits while it is held.
  const locked = async <T>(fn: () => T): Promise<T> => {
    const end = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      let lock: { release(): void };
      try {
        lock = holdLock(join(d.dir, "telemetry.lock"), "another updater process is writing telemetry");
      } catch (e) {
        if (!(e instanceof Busy) || performance.now() >= end) throw e;
        await Bun.sleep(20);
        continue;
      }
      try {
        return fn();
      } finally {
        lock.release();
      }
    }
  };

  function lose(j: Journal, n: number) {
    if (n <= 0) return;
    j.lost += n;
    j.gap ??= { at: iso() };
  }
  const clearPending = (j: Journal) => {
    j.events = [];
    j.lost = 0;
    j.gap = null;
    j.failures = 0;
    j.next_at = null;
    j.usage = null;
  };

  /** telemetry.json, made or brought up to date (under the lock): a clone re-rolls the id and drops the copied journal's pending work. */
  function ensure(j: Journal): Identity {
    const machine = machineKey(d.readFile);
    const was = readIdentity();
    let id: Identity = was ?? { install_id: randomUUID(), machine, created_at: iso(), env_off: false, host_kind: "server" };
    if (id.machine !== machine) {
      id = { ...id, install_id: randomUUID(), machine, created_at: iso() };
      clearPending(j);
      j.daily = null;
      // The copied state.json's settled run belongs to the machine it was copied from.
      j.boundary = iso();
    }
    if (envOff(d.env)) id = { ...id, env_off: true };
    else if (envOn(d.env)) id = { ...id, env_off: false };
    // The server's own opt-out turned on or off: what waits goes, and nothing from before this moment is ever sent. The boundary is
    // durable before the identity says on, so no reader (an unlocked /status, a crash between the writes) sees on with the old one.
    if (was && was.env_off !== id.env_off) {
      goOff(j);
      save(jPath, j);
    }
    const kind = d.env.AIDENHQ_HOST_KIND?.trim();
    if (kind) id = { ...id, host_kind: kind === "mac-vm" || kind === "test" ? kind : "server" };
    if (JSON.stringify(id) !== JSON.stringify(was)) save(idPath, id);
    return id;
  }

  const gate = (id: Identity | null, j: Journal): { off: boolean; reason: "env" | "setting" | null } => {
    if (id?.env_off || envOff(d.env)) return { off: true, reason: "env" };
    if ((j.consent ?? d.settings().telemetry) === false) return { off: true, reason: "setting" };
    return { off: false, reason: null };
  };
  const goOff = (j: Journal) => {
    clearPending(j);
    j.boundary = iso();
  };

  /** Queues `e` unless telemetry is off (which clears what waits), it is already queued or sent, or it predates the boundary. */
  function add(j: Journal, id: Identity, e: TelemetryEvent): void {
    if (gate(id, j).off) return goOff(j);
    if (j.boundary && Date.parse(e.at) < Date.parse(j.boundary)) return;
    if (j.sent.includes(e.id) || j.events.some((x) => x.id === e.id)) return;
    const ok = validEvents([e]);
    if (!ok.events.length) return console.error(`updater: a ${e.kind} event failed the telemetry contract and is dropped`);
    j.events.push(...ok.events);
    if (j.events.length > CAP) lose(j, j.events.splice(0, j.events.length - CAP).length);
  }
  const queue = (e: TelemetryEvent | null) =>
    e
      ? locked(() => {
          const j = readJournal();
          add(j, ensure(j), e);
          save(jPath, j);
        })
      : Promise.resolve();

  // Docker's version, read at most once a UTC day and cached: /status serves the cache and never waits on Docker. A failed read
  // (Docker not up yet after a boot) is not cached, so the next tick asks again.
  let docker: { day: string; major: number } | null = null;
  const refreshDocker = async () => {
    const day = iso().slice(0, 10);
    if (docker?.day === day) return;
    // ignore: an unreadable Docker leaves the last version read (or null) in the facts, never a failed send.
    const major = Number.parseInt((await d.docker().catch(() => null)) ?? "", 10);
    if (Number.isInteger(major) && major >= 0 && major <= 999) docker = { day, major };
  };

  function hostEnv(id: Identity): HostEnv {
    const mode = d.exposure();
    const s = d.settings();
    const arch = d.arch === "x64" ? "amd64" : d.arch === "arm64" ? "arm64" : "other";
    const age = (d.now() - Date.parse(id.created_at)) / DAY_MS;
    return {
      ...osOf(d.readFile("/etc/os-release")),
      arch,
      docker_major: docker?.major ?? null,
      host_kind: id.host_kind,
      exposure: mode === "public" || mode === "tailscale" || mode === "local" ? mode : null,
      install_age_days: Number.isFinite(age) ? clampInt(Math.floor(age), 0, 36_500) : 0,
      tz_offset_min: tzOffset(s.timezone, new Date(d.now())),
    };
  }

  const gapEvent = (j: Journal, id: Identity): TelemetryEvent | null => (j.lost > 0 && j.gap ? { kind: "telemetry.gap", id: eventId(["gap", id.install_id, j.gap.at]), at: j.gap.at, lost: Math.min(j.lost, 10_000_000), pruned: false } : null);

  /** One bounded pass: snapshot under the lock, send outside it, then settle what was acknowledged under the lock again. */
  async function drain(): Promise<void> {
    const snap = await locked(() => {
      const j = readJournal();
      const id = ensure(j);
      if (gate(id, j).off) {
        goOff(j);
        save(jPath, j);
        return null;
      }
      save(jPath, j);
      const gap = gapEvent(j, id);
      if (!j.events.length && !gap) return null;
      if (j.next_at !== null && d.now() < j.next_at) return null;
      // The owner's choice is not known here yet (an install from before telemetry, its kernel's first push still to come): what
      // waits stays until it is, so an owner who turned it off is never sent to. A fresh install has no owner setting yet: it sends.
      if (j.consent === null && d.settings().revision !== "") return null;
      return { id, boundary: j.boundary, events: [...(gap ? [gap] : []), ...j.events] };
    });
    if (!snap) return;
    // ignore: an unreadable state.json leaves the batch's release null; the events are sent all the same.
    const s = await d.state().catch(() => null);
    const running = s ? runningOf(s) : null;
    const head = { v: 1 as const, install_id: snap.id.install_id, producer: "updater" as const, release: wireRelease(running?.release), env: hostEnv(snap.id) };
    const results: { events: TelemetryEvent[]; r: Awaited<ReturnType<typeof send>> }[] = [];
    // Consent is judged again before every request: a batch the owner turned off (or off and on again) while an earlier one was out
    // never goes. Read only, never holding the lock over HTTP.
    const still = () => {
      const j = readJournal();
      const id = readIdentity();
      return id !== null && !gate(id, j).off && j.boundary === snap.boundary;
    };
    for (const b of chunk(snap.events, head, new Date(d.now()))) {
      if (!still()) break;
      const r = await send(b, { fetch: d.fetch, ...(d.url ? { url: d.url } : {}), timeoutMs: d.timeoutMs ?? 15_000 });
      results.push({ events: b.events, r });
      if (!r.ok) break;
    }
    await locked(() => {
      const j = readJournal();
      const id = ensure(j);
      // A consent flip while the batch was out: everything goes, nothing is put back.
      if (gate(id, j).off) return save(jPath, (goOff(j), j));
      // A new id (a clone) or a boundary since the snapshot: this answer belongs to a queue that no longer exists.
      if (id.install_id !== snap.id.install_id || j.boundary !== snap.boundary) return;
      const at = iso();
      for (const { events, r } of results) {
        const gap = events.find((e) => e.kind === "telemetry.gap");
        const ids = new Set(events.filter((e) => e.kind !== "telemetry.gap").map((e) => e.id));
        const drop = () => {
          const before = j.events.length;
          j.events = j.events.filter((e) => !ids.has(e.id));
          return before - j.events.length;
        };
        if (r.ok) {
          drop();
          j.sent = [...j.sent.filter((x) => !ids.has(x) && x !== gap?.id), ...ids, ...(gap ? [gap.id] : [])].slice(-SENT_KEPT);
          if (gap?.kind === "telemetry.gap" && j.gap?.at === gap.at) {
            j.lost = Math.max(0, j.lost - gap.lost);
            // A remainder lost since the snapshot is a new gap: the receiver keeps one row per id, so reusing it would overwrite this one.
            j.gap = j.lost > 0 ? { at } : null;
          }
          // Events the receiver refused are lost (the next gap says so), never resent.
          lose(j, r.rejected);
          j.failures = 0;
          j.next_at = null;
          j.last = { at, ok: r.rejected === 0 };
          continue;
        }
        j.last = { at, ok: false };
        if (r.retry) {
          j.failures += 1;
          j.next_at = d.now() + backoffMs(j.failures);
          break;
        }
        // Refused for good: the batch's events are counted lost and remembered as handled (a restart's resume never queues a
        // settled outcome again); a refused gap-only batch drops the gap, so it never loops.
        j.sent = [...j.sent.filter((x) => !ids.has(x)), ...ids].slice(-SENT_KEPT);
        if (gap?.kind === "telemetry.gap" && !ids.size && j.gap?.at === gap.at) {
          j.lost = Math.max(0, j.lost - gap.lost);
          j.gap = j.lost > 0 ? { at } : null;
        }
        lose(j, drop());
        break;
      }
      save(jPath, j);
    });
  }

  return {
    /** The settlement hook (run.ts): a settled run's outcome is journaled. */
    record: (s: UpdaterState) => queue(outcomeEvent(s)),
    /** A host problem the updater's own probe found (run.ts `serverSettle`), once per episode. */
    problem: (check: "box_network", episode: string) => queue({ kind: "upgrade.problem", id: eventId(["upgrade.problem", check, episode]), at: iso(), check, module: "kernel", subject: null, run_end: null }),
    /** The installer failed after it knew its release, with no settled run to report it. */
    installFailed(o: { from: string | null; to: string; started: string }) {
      const to = wireRelease(o.to);
      if (!to) return Promise.resolve();
      return queue({ kind: "update.outcome", id: eventId(["install.failed", o.started]), at: iso(), from: wireRelease(o.from), to, trigger: "install", outcome: "failed", failed_step: null, error_class: "other", rolled_back: false, phase_s: {}, dark_s: null, killed_at_grace: false, dumped: false, migrated: false });
    },
    /** The host kind the installer recorded: a command run later has no installer environment to say it. */
    hostKind: () => readIdentity()?.host_kind,
    /** The identity made (or its sticky opt-out recorded) now: the installer calls it before its service can send anything. */
    ensure: () =>
      locked(() => {
        const j = readJournal();
        ensure(j);
        save(jPath, j);
      }),
    /** The owner's setting from a settings push, recorded before anything else of the push can fail: a change clears what waits. */
    consent: (on: boolean, cut?: string) =>
      locked(() => {
        const j = readJournal();
        // Only newer intent counts: a push carrying an older word, or none (a restored database, a kernel behind), never changes
        // a word recorded here. A recorded cut that can't be read as a time is no word.
        const held = j.cut !== null && !Number.isNaN(Date.parse(j.cut));
        if (held && (cut === undefined || !(Date.parse(cut) > Date.parse(j.cut ?? "")))) return;
        // The owner turned it off and on again before this push reached here: the value is the same, the boundary is not.
        const moved = cut !== undefined && cut !== j.cut;
        if (j.consent === on && !moved) return;
        const was = j.consent ?? d.settings().telemetry;
        j.consent = on;
        if (cut !== undefined) j.cut = cut;
        if (was !== on || moved) goOff(j);
        save(jPath, j);
      }),
    /** What `GET /status` tells the kernel; null until telemetry.json exists. Reads only, and Docker from the cache. */
    host(): z.infer<typeof TelemetryHost> | null {
      const id = readIdentity();
      if (!id) return null;
      const j = readJournal();
      const g = gate(id, j);
      return { install_id: id.install_id, off: g.off, off_reason: g.reason, since: j.boundary, env: hostEnv(id) };
    },
    drain,
    /** The serve job: the identity, today's `host.daily` once, the last closed hour's `host.health` once, then the drain. */
    async tick() {
      await refreshDocker();
      const day = iso().slice(0, 10);
      const thisHour = new Date(Math.floor(d.now() / 3_600_000) * 3_600_000).toISOString();
      // Probed once an hour (again the next tick for whichever of the two readings is missing), and only while telemetry is on (judged again when the reading is journaled).
      const before = readJournal();
      const known = readIdentity();
      const readings = d.hostReadings && known && !gate(known, before).off && (before.health !== thisHour || before.usage?.hour !== thisHour) ? await d.hostReadings(before.usage).catch((e: unknown) => (console.error("updater: reading host health failed:", e), null)) : null;
      const s = await d.state();
      const daily = { auto_update: d.settings().auto_update, retry_pending: await d.retryPending(), latest_seen: wireRelease(d.available()) };
      await locked(() => {
        const j = readJournal();
        const id = ensure(j);
        if (gate(id, j).off) goOff(j);
        else if (j.daily !== day) {
          add(j, id, { kind: "host.daily", id: eventId(["host.daily", id.install_id, day]), at: iso(), day, running: wireRelease(s ? runningOf(s)?.release : null), phase: s?.phase ?? "none", ...daily });
          j.daily = day;
        }
        const { health, usage } = (!gate(id, j).off && readings) || {};
        if (health && j.health !== health.hour) {
          add(j, id, { ...health, id: eventId(["host.health", id.install_id, health.hour]) });
          j.health = health.hour;
        }
        // A reading from before a consent change that landed meanwhile is no base for the next average.
        if (usage && j.usage?.hour !== usage.snapshot.hour && !(j.boundary && usage.snapshot.at < Date.parse(j.boundary))) {
          add(j, id, { ...usage.event, id: eventId(["host.usage", id.install_id, usage.snapshot.hour]) });
          j.usage = usage.snapshot;
        }
        save(jPath, j);
      });
      await drain();
    },
    /** The installer's one drain, bounded: it never holds the installer's exit past `ms`. */
    drainWithin: (ms: number) =>
      Promise.race([
        drain().catch((e: unknown) => console.error("updater: sending product telemetry failed:", e)),
        new Promise<void>((r) => setTimeout(r, ms).unref()),
      ]),
  };
}
