// The updater's product telemetry through its real entries: a wired updater on temp folders with its own environment, a fake
// endpoint and a clock only the test moves (the preload turns the real process's telemetry off).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Phase, backoffMs } from "../../src/kinds/telemetry.ts";
import { InFlight, Paths, createApi, install, resume, runUpgrade, wire, type UpdaterState } from "../../src/updater/index.ts";
import { until } from "../until.ts";
import { PREVIOUS, TARGET, fakeHost, manifest, source, state } from "./world.ts";

type Env = Record<string, string | undefined>;
type Batch = { install_id: string; producer: string; release: string | null; env: Record<string, unknown>; events: ({ id: string; kind: string } & Record<string, unknown>)[] };
type Answer = { status: number; rejected?: number } | "hang" | "abortable";
const T0 = Date.parse("2026-12-10T03:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();

/** A wired updater on `dir` (a fresh one unless given): the posts it made, its journal and identity files, and the clock. */
function world(o: { dir?: string; env?: Env; machine?: string; answer?: (b: Batch, n: number) => Answer | Promise<Answer>; timeoutMs?: number; clock?: { t: number } } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "ahq-tel-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.data, paths.run]) mkdirSync(p, { recursive: true });
  const clock = o.clock ?? { t: T0 };
  const posts: Batch[] = [];
  const host: Record<string, string> = { "/sys/class/dmi/id/product_uuid": o.machine ?? "4c4c4544-raw-machine-uuid", "/etc/os-release": 'ID=ubuntu\nVERSION_ID="24.04"\n' };
  const fetchFake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (!String(input).includes("telemetry.aidenhq.ai")) throw new Error("connect ECONNREFUSED");
    // as: the producer's own JSON, parsed back for the assertions.
    const b = JSON.parse(String(init.body)) as Batch;
    posts.push(b);
    const a = (await o.answer?.(b, posts.length)) ?? { status: 200 };
    if (a === "hang") return new Promise<never>(() => {});
    if (a === "abortable") return new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    // A 200 carries the receiver's receipt; anything else, no body.
    return a.status === 200 ? Response.json({ accepted: b.events.length - (a.rejected ?? 0), rejected: a.rejected ?? 0 }) : new Response("", { status: a.status });
  }) as unknown as typeof fetch;
  // No real host command runs: Docker answers its version, every other command succeeds with no output.
  const exec: NonNullable<Parameters<typeof wire>[0]>["exec"] = async (argv) => ({ code: 0, out: argv[0] === "docker" && argv[1] === "version" ? "27.3.1\n" : "", err: "" });
  const w = wire({ paths, dir, source: source(), say: () => {}, exec, now: () => clock.t, sleep: async (ms) => void (clock.t += ms), fetch: fetchFake, telemetry: { env: o.env ?? {}, readFile: (p) => host[p] ?? null, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) } });
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  return { w, dir, clock, posts, journal: () => read("telemetry-journal.json"), identity: () => read("telemetry.json"), api: createApi(w.api) };
}

/** A settled state, journaled as a restart's resume journals it. */
const settle = async (w: ReturnType<typeof wire>, s: UpdaterState) => (await w.store.write(s), await resume(fakeHost([]), w.store));

const PHASES = { verified: iso(0), preflight: iso(10_000), pulled: iso(20_000), draining: iso(80_000), stopped: iso(90_000), migrated: iso(100_000), started: iso(130_000), prepared: iso(140_000), reopening: iso(150_000), good: iso(160_000) };
const SECRET = "the dump failed: https://secret.example/token=abc at /var/lib/aidenhq/x";

test("a settled run is reported as a closed outcome: trigger, failed step, error class, phase seconds; never its words", async () => {
  const t = world();
  const good = state("good", { settled: true, attempt: iso(0), at: iso(200_000), phases: PHASES, stops: [{ name: "kernel", s: 3, code: 0 }], why: SECRET });
  // Failed at the migration: the revert is recorded as `last`, the step it reverted from is what failed.
  const migrate = state("failed", { attempt: iso(1), at: iso(400_000), last: "reverting", why: SECRET, phases: { verified: iso(300_000), stopped: iso(310_000), migrated: iso(320_000), reverting: iso(330_000) } });
  const rollback = state("failed", { attempt: iso(2), at: iso(600_000), last: "restored", dumped: true, origin: "cli", why: SECRET, phases: { verified: iso(500_000), stopped: iso(505_000), dumped: iso(510_000), migrated: iso(520_000), started: iso(530_000), rollback: iso(540_000), restored: iso(550_000) }, stops: [{ name: "kernel", s: 30, code: 137 }] });
  const forward = state("failed_forward", { attempt: iso(3), at: iso(800_000), last: "reopening", nightly: false, why: SECRET, phases: { verified: iso(700_000), reopening: iso(790_000) } });
  const fresh = state("good", { settled: true, attempt: iso(4), at: iso(900_000), origin: "install", from: null, nightly: false });
  for (const s of [good, migrate, rollback, forward, fresh]) await settle(t.w, s);
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(1);
  const b = t.posts[0]!;
  expect(JSON.stringify(b)).not.toContain("secret");
  expect(JSON.stringify(b)).not.toContain("/var/lib");
  expect(b).toMatchObject({ v: 1, producer: "updater", install_id: t.identity().install_id, release: TARGET.release, env: { os: "ubuntu", os_major: 24, host_kind: "server", exposure: "local", install_age_days: 0, tz_offset_min: 0 } });
  const common = { kind: "update.outcome", from: PREVIOUS.release, to: TARGET.release, dumped: false, killed_at_grace: false };
  expect(b.events.map(({ id: _, ...e }) => e)).toEqual([
    { ...common, at: iso(200_000), trigger: "night", outcome: "good", failed_step: null, error_class: null, rolled_back: false, migrated: true, dark_s: 70, phase_s: { verified: 10, preflight: 10, pulled: 60, draining: 10, stopped: 10, migrated: 30, started: 10, prepared: 10, reopening: 10, good: 40 } },
    { ...common, at: iso(400_000), trigger: "night", outcome: "failed", failed_step: "migrated", error_class: "migrate", rolled_back: false, migrated: true, dark_s: null, phase_s: { verified: 10, stopped: 10, migrated: 10, reverting: 70 } },
    { ...common, at: iso(600_000), trigger: "cli", outcome: "failed", failed_step: "started", error_class: "health", rolled_back: true, migrated: true, dumped: true, killed_at_grace: true, dark_s: null, phase_s: { verified: 5, stopped: 5, dumped: 10, migrated: 10, started: 10, rollback: 10, restored: 50 } },
    { ...common, at: iso(800_000), trigger: "update_now", outcome: "failed_forward", failed_step: "reopening", error_class: "health", rolled_back: false, migrated: false, dark_s: null, phase_s: { verified: 90, reopening: 10 } },
    { ...common, from: null, at: iso(900_000), trigger: "install", outcome: "good", failed_step: null, error_class: null, rolled_back: false, migrated: false, dark_s: null, phase_s: {} },
  ]);
  // Acknowledged: a resume of the same settled state never queues it again.
  await settle(t.w, fresh);
  expect(t.journal().events).toEqual([]);
});

test("the contract's in-flight phases are the updater's", () => {
  const contract = Phase.options[0];
  expect("options" in contract ? contract.options : null).toEqual(InFlight.options);
});

test("the identity: minted once per machine, a clone re-rolls it and drops the copied queue, the opt-out is sticky", async () => {
  const a = world();
  await a.w.telemetry.ensure();
  const first = a.identity();
  expect(first.install_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(first.machine).toMatch(/^[0-9a-f]{64}$/);
  expect(readFileSync(join(a.dir, "telemetry.json"), "utf8")).not.toContain("raw-machine-uuid");
  await world({ dir: a.dir }).w.telemetry.ensure();
  expect(a.identity().install_id).toBe(first.install_id);
  const copied = state("failed", { attempt: iso(-60_000), at: iso(-60_000) });
  await settle(a.w, copied);
  expect(a.journal().events).toHaveLength(1);
  // The disk booted on another machine: a new install, and the copied run is the other machine's.
  const clone = world({ dir: a.dir, machine: "another-machine" });
  await clone.w.telemetry.ensure();
  expect(clone.identity().install_id).not.toBe(first.install_id);
  expect(clone.journal().events).toEqual([]);
  await settle(clone.w, copied);
  expect(clone.journal().events).toEqual([]);
  // The installer's opt-out stays when a later process (an update unit, the service) has none; empty values are absent.
  const sticky = (env: Env) => world({ dir: a.dir, machine: "another-machine", env }).w.telemetry.ensure().then(() => clone.identity());
  expect(await sticky({ DO_NOT_TRACK: "1", AIDENHQ_HOST_KIND: "mac-vm" })).toMatchObject({ env_off: true, host_kind: "mac-vm" });
  expect(await sticky({})).toMatchObject({ env_off: true, host_kind: "mac-vm" });
  expect(await sticky({ DO_NOT_TRACK: "", AIDENHQ_TELEMETRY: "", AIDENHQ_HOST_KIND: "" })).toMatchObject({ env_off: true, host_kind: "mac-vm" });
  expect(await sticky({ AIDENHQ_TELEMETRY: "on" })).toMatchObject({ env_off: false });
  expect(await sticky({ DO_NOT_TRACK: "" })).toMatchObject({ env_off: false });
});

test("two settlements between ticks are both sent: the journal, not the last state.json", async () => {
  const t = world();
  await t.w.store.write(state("good", { to: PREVIOUS, from: null, settled: true }));
  const host = fakeHost([]);
  host.fail.pull = "registry down";
  const now = () => new Date(t.clock.t);
  const sleep = async (ms: number) => void (t.clock.t += ms);
  expect((await runUpgrade(host, t.w.store, TARGET, { origin: "kernel", nightly: true, manifestSha256: "9".repeat(64), now, sleep })).phase).toBe("failed");
  t.clock.t += 60_000;
  host.fail = {};
  expect((await runUpgrade(host, t.w.store, TARGET, { origin: "kernel", nightly: false, manifestSha256: "9".repeat(64), now, sleep })).phase).toBe("good");
  await t.w.telemetry.tick();
  expect(t.posts).toHaveLength(1);
  expect(t.posts[0]!.env).toMatchObject({ docker_major: 27 });
  expect(t.posts[0]!.events.map((e) => [e.kind, e.outcome ?? e.phase, e.error_class])).toEqual([
    ["update.outcome", "failed", "network"],
    ["update.outcome", "good", null],
    ["host.daily", "good", undefined],
  ]);
  // One host.daily a UTC day.
  await settle(t.w, state("failed", { attempt: iso(9), at: iso(9) }));
  await t.w.telemetry.tick();
  expect(t.posts[1]!.events.map((e) => e.kind)).toEqual(["update.outcome"]);
});

test("a failed fresh install is reported once, and the installer's own drain sends it", async () => {
  const t = world();
  const host = Object.assign(fakeHost([]), { bootstrap: async () => Promise.reject(new Error("postgres did not start")) });
  const deps: Parameters<typeof install>[0] = {
    say: () => {}, store: t.w.store, host, telemetry: t.w.telemetry, logFile: join(t.dir, "install.log"),
    manifest: async () => ({ manifest: manifest(), sha256: "a".repeat(64) }),
    setup: { packages: async () => "/usr/bin/runsc", dirs: () => {}, unit: async () => {}, removeUnit: async () => {} },
    daemon: async () => {}, seed: async () => {},
    exposure: { recover: async () => {}, read: () => ({ mode: "local", lan: false }), facts: async () => ({ tailnet: null, publicIPv4: null }), resolve: async () => ({ mode: "local", lan: false }), switch: async () => ({ ok: true }), verify: async () => ({ ok: true, url: "http://localhost:3121", notes: [] }) },
    kernel: async () => "", down: async () => {}, sshTunnel: async () => "",
  };
  expect(await install(deps, { exposure: "local", oneClick: false, dryRun: false, uninstall: false })).toBe(1);
  await t.w.telemetry.drainWithin(5_000);
  expect(t.posts).toHaveLength(1);
  expect(t.posts[0]!.events).toEqual([expect.objectContaining({ kind: "update.outcome", from: null, to: manifest().release, trigger: "install", outcome: "failed", failed_step: null, error_class: "other", rolled_back: false, phase_s: {} })]);
  expect(t.journal().events).toEqual([]);
});

test("a refused batch is dropped and its count goes out as a gap; a refused gap is dropped too", async () => {
  let status = 400;
  const t = world({ answer: () => ({ status }) });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await settle(t.w, state("failed", { attempt: iso(2), at: iso(2) }));
  await t.w.telemetry.drain();
  expect(t.journal()).toMatchObject({ events: [], lost: 2 });
  // A restart's resume of the refused (settled) state never queues it again: it was handled, not lost twice.
  await resume(fakeHost([]), t.w.store);
  expect(t.journal().events).toEqual([]);
  status = 200;
  await t.w.telemetry.drain();
  expect(t.posts[1]!.events).toEqual([expect.objectContaining({ kind: "telemetry.gap", lost: 2, pruned: false })]);
  expect(t.journal()).toMatchObject({ lost: 0, gap: null });
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(2);
  // A receiver that refuses the gap itself: it goes, rather than being sent forever.
  status = 400;
  await settle(t.w, state("failed", { attempt: iso(3), at: iso(3) }));
  await t.w.telemetry.drain();
  await t.w.telemetry.drain();
  expect(t.posts[3]!.events.map((e) => e.kind)).toEqual(["telemetry.gap"]);
  expect(t.journal()).toMatchObject({ events: [], lost: 0, gap: null });
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(4);
});

test("a rate limit backs off, and a new arrival does not cut the wait short", async () => {
  let status = 429;
  const t = world({ answer: () => ({ status }) });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await t.w.telemetry.drain();
  expect(t.journal()).toMatchObject({ failures: 1, next_at: t.clock.t + backoffMs(1), last: { ok: false } });
  status = 200;
  await settle(t.w, state("failed", { attempt: iso(2), at: iso(2) }));
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(1);
  t.clock.t += backoffMs(1);
  await t.w.telemetry.drain();
  expect(t.posts[1]!.events).toHaveLength(2);
  expect(t.journal()).toMatchObject({ events: [], failures: 0, next_at: null, last: { ok: true } });
});

test("a process killed mid-send leaves the batch queued; the next one sends the same ids", async () => {
  const first = world({ answer: () => "hang" });
  await settle(first.w, state("failed", { attempt: iso(1), at: iso(1) }));
  void first.w.telemetry.drain();
  await until("the send", async () => first.posts.length === 1);
  const again = world({ dir: first.dir });
  await again.w.telemetry.drain();
  expect(again.posts[0]!.events.map((e) => e.id)).toEqual(first.posts[0]!.events.map((e) => e.id));
  expect(again.journal().events).toEqual([]);
});

const push = (api: ReturnType<typeof world>["api"], telemetry?: boolean, cut?: string) => api.fetch(new Request("http://updater/config", { method: "PUT", body: JSON.stringify({ revision: "r", auto_update: true, timezone: "UTC", exposure: "local", foreign_enabled: [], ...(telemetry === undefined ? {} : { telemetry }), ...(cut ? { telemetry_cut: cut } : {}) }) }));

test("turned off while a batch is out: everything goes and nothing comes back", async () => {
  let api: ReturnType<typeof world>["api"] | undefined;
  const t = world({ answer: async () => (api && (await push(api, false)), { status: 200 }) });
  api = t.api;
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(1);
  expect(t.journal()).toMatchObject({ events: [], sent: [], consent: false });
  await settle(t.w, state("failed", { attempt: iso(2), at: iso(2) }));
  await t.w.telemetry.tick();
  expect(t.journal().events).toEqual([]);
  expect(t.posts).toHaveLength(1);
});

test("off then on again never replays what settled before: only what settles after is queued", async () => {
  const t = world();
  const before = state("failed", { attempt: iso(1), at: iso(1) });
  await settle(t.w, before);
  expect(t.journal().events).toHaveLength(1);
  t.clock.t += 60_000;
  expect((await push(t.api, false)).status).toBe(200);
  expect(t.journal().events).toEqual([]);
  expect((await push(t.api, true)).status).toBe(200);
  await settle(t.w, before);
  expect(t.journal().events).toEqual([]);
  await settle(t.w, state("failed", { attempt: iso(70_000), at: iso(70_000) }));
  expect(t.journal().events).toHaveLength(1);
});

test("an install from before telemetry holds what it queued until the kernel's push says the owner's choice", async () => {
  const t = world();
  // Settings were pushed before (a revision), but none said telemetry: the owner may have turned it off.
  t.w.cfg.write({ ...t.w.cfg.read(), revision: "r-old" });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(0);
  expect(t.journal().events).toHaveLength(1);
  expect((await push(t.api, true)).status).toBe(200);
  await t.w.telemetry.drain();
  expect(t.posts).toHaveLength(1);
});

test("an opt-out in the service's environment is off whatever the setting says, and nothing is sent", async () => {
  const t = world({ env: { DO_NOT_TRACK: "1" } });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await t.w.telemetry.tick();
  expect(t.posts).toEqual([]);
  const status = await (await t.api.fetch(new Request("http://updater/status"))).json();
  expect(status.telemetry).toMatchObject({ off: true, off_reason: "env" });
});

test("a hanging endpoint never holds an update: the run settles while the send waits, and the send gives up on its own", async () => {
  let answer: (a: Answer) => void = () => {};
  const held = new Promise<Answer>((r) => (answer = r));
  const t = world({ answer: () => held });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  let sent = false;
  const out = t.w.telemetry.drain().then(() => void (sent = true));
  await until("the send", async () => t.posts.length === 1);
  const start = t.clock.t;
  const s = await runUpgrade(fakeHost([]), t.w.store, TARGET, { origin: "kernel", nightly: true, manifestSha256: "9".repeat(64), now: () => new Date(t.clock.t), sleep: async (ms) => void (t.clock.t += ms) });
  expect(s.phase).toBe("good");
  expect(t.clock.t).toBe(start);
  expect(sent).toBe(false);
  answer({ status: 503 });
  await out;
  expect(t.journal()).toMatchObject({ failures: 1, next_at: t.clock.t + backoffMs(1) });
  expect(t.journal().events.map((e: { outcome: string }) => e.outcome)).toEqual(["failed", "good"]);
  // An endpoint that never answers: the send's own timeout ends the drain, as a failure to retry.
  const dead = world({ answer: () => "abortable", timeoutMs: 20 });
  await settle(dead.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await dead.w.telemetry.drain();
  expect(dead.journal()).toMatchObject({ failures: 1, events: [expect.objectContaining({ kind: "update.outcome" })] });
});

test("the server's opt-out coming and going moves the boundary the kernel reads as since", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-tel-"));
  const on = world({ dir });
  await on.w.telemetry.tick();
  expect(on.w.api.telemetry?.host()?.since ?? null).toBeNull();
  const off = world({ dir, env: { DO_NOT_TRACK: "1" }, clock: { t: T0 + 60_000 } });
  await off.w.telemetry.tick();
  expect(off.w.api.telemetry?.host()).toMatchObject({ off: true, off_reason: "env" });
  const back = world({ dir, env: { AIDENHQ_TELEMETRY: "on" }, clock: { t: T0 + 120_000 } });
  await back.w.telemetry.tick();
  expect(back.w.api.telemetry?.host()).toMatchObject({ off: false, since: iso(120_000) });
});

test("off and on again before a push reached the updater: the same value with a new change is still a boundary", async () => {
  const t = world();
  expect((await push(t.api, true, "2026-12-10T01:00:00.000Z")).status).toBe(200);
  t.clock.t += 60_000;
  await settle(t.w, state("failed", { attempt: iso(30_000), at: iso(30_000) }));
  expect(t.journal().events).toHaveLength(1);
  t.clock.t += 60_000;
  // The owner turned it off (02:00) and on (03:00) before the kernel pushed: only `on` arrives, with the newer change.
  expect((await push(t.api, true, "2026-12-10T03:00:00.000Z")).status).toBe(200);
  expect(t.journal()).toMatchObject({ events: [], cut: "2026-12-10T03:00:00.000Z", consent: true });
  await settle(t.w, state("failed", { attempt: iso(30_000), at: iso(30_000) }));
  expect(t.journal().events).toEqual([]);
});

test("the receiver's receipt decides: refused events are lost and said in a gap, an older word never turns it back on", async () => {
  const t = world({ answer: (_b, n) => (n === 1 ? { status: 200, rejected: 1 } : { status: 200 }) });
  await settle(t.w, state("failed", { attempt: iso(1), at: iso(1) }));
  await t.w.telemetry.drain();
  expect(t.journal()).toMatchObject({ events: [], lost: 1, last: { ok: false } });
  await t.w.telemetry.drain();
  expect(t.posts[1]!.events).toEqual([expect.objectContaining({ kind: "telemetry.gap", lost: 1 })]);
  // The owner's off at 10:00; a restored database's kernel later pushes its older on (09:00): it stays off.
  expect((await push(t.api, false, "2026-12-10T10:00:00.000Z")).status).toBe(200);
  expect((await push(t.api, true, "2026-12-10T09:00:00.000Z")).status).toBe(200);
  expect(t.w.api.telemetry?.host()).toMatchObject({ off: true, off_reason: "setting" });
  // A database restored to before any telemetry change pushes the default with no word at all: it stays off too.
  expect((await push(t.api, true)).status).toBe(200);
  expect(t.w.api.telemetry?.host()).toMatchObject({ off: true, off_reason: "setting" });
  expect((await push(t.api, true, "2026-12-10T11:00:00.000Z")).status).toBe(200);
  expect(t.w.api.telemetry?.host()).toMatchObject({ off: false });
});

test("a Mac VM install says so in every batch; an absent, empty or unknown kind is a server", async () => {
  for (const [kind, want] of [["mac-vm", "mac-vm"], [" mac-vm ", "mac-vm"], ["", "server"], [undefined, "server"], ["lima", "server"]] as const) {
    const t = world({ env: kind === undefined ? {} : { AIDENHQ_HOST_KIND: kind } });
    await settle(t.w, state("good", { settled: true, attempt: iso(0), at: iso(200_000), phases: PHASES }));
    await t.w.telemetry.drain();
    expect(t.posts[0]?.env.host_kind).toBe(want);
  }
});

// Overhead: a drain of a full journal (its 1,000-event cap) is read, chunked and acknowledged in one pass; its CPU is bounded.
test("one drain of a full 1,000-event journal stays within its CPU budget and a bounded number of requests", async () => {
  const t = world();
  for (let i = 0; i < 1000; i++) await settle(t.w, state("good", { settled: true, attempt: iso(i * 1000), at: iso(i * 1000 + 500), phases: PHASES }));
  expect(t.journal().events).toHaveLength(1000);
  const before = process.cpuUsage();
  const wall = performance.now();
  await t.w.telemetry.drain();
  const cpu = process.cpuUsage(before);
  const ms = { cpu: Math.round((cpu.user + cpu.system) / 1000), wall: Math.round(performance.now() - wall) };
  console.log(`updater drain of 1,000 journaled events: ${ms.cpu} ms CPU, ${ms.wall} ms wall, ${t.posts.length} requests`);
  expect(t.posts.length).toBeLessThanOrEqual(3);
  expect(t.journal().events).toHaveLength(0);
  // Timing budgets are the bench's (`AIDENHQ_BENCH=1`): a loaded runner never fails the regular suite on a clock.
  if (process.env.AIDENHQ_BENCH === "1") expect(ms.cpu).toBeLessThan(200);
  if (process.env.AIDENHQ_BENCH === "1") expect(ms.wall).toBeLessThan(2000);
});
