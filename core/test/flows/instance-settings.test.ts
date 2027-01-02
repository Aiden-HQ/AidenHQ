import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileDeploySettled } from "../../src/events/index.ts";
import { createUpdateLoop, observeUpdateBlocks, httpCall, PLATFORM_MANAGED, PRODUCT_REPO, updaterClient, type Deployed, type FullClient, type UpdateTarget } from "../../src/lifecycle/index.ts";
import { Refused, chainStore, compareCore, createApi, fileStore, type Config } from "../../src/updater/index.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { PREVIOUS, TARGET, h, memFs, state } from "../updater/world.ts";
import { until } from "../until.ts";

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

type Available = NonNullable<ReturnType<Parameters<typeof createApi>[0]["available"]>>;
const SHA = h("9");
const DIR = "/var/lib/aidenhq/updater";

// The kernel's client talking to the real updater API handler in-process (the socket carries the same HTTP).
// `hops`: the releases the channel offers in order (each stop, then the newest), each with its own manifest digest; the check offers
// the first newer than the running one, and an update records its run unsettled, as a real one is until it reopens. `fs`: the
// host's files from an earlier pair, for an updater (and its kernel) that restarted.
function pair(o: { fail?: (c: Config) => boolean; applied?: Config[]; available?: Available | null; updateStarted?: string[]; running?: string; phase?: "good" | "failed"; settled?: boolean; failed?: { last: "pulled" | "prepared"; attempt?: string; at?: string }; retries?: Record<string, { attempts: number; at: string; after: string }>; hops?: Available[]; fs?: ReturnType<typeof memFs>; now?: string } = {}) {
  const fs = o.fs ?? memFs([]);
  const at = o.failed?.attempt ?? "2026-12-06T00:00:00.000Z";
  const current = o.failed
    ? state("failed", { to: TARGET, from: PREVIOUS, why: "pull: connection reset", last: o.failed.last, attempt: at, at: o.failed.at ?? at })
    : state(o.phase ?? "good", { to: o.running ? { ...PREVIOUS, release: o.running } : PREVIOUS, from: null, settled: o.settled ?? true });
  if (!o.fs) fs.files.set(`${DIR}/state.json`, JSON.stringify(current));
  if (o.retries) fs.files.set(`${DIR}/retries.json`, JSON.stringify(o.retries));
  const store = fileStore(DIR, fs);
  let avail: Available | null = o.hops ? null : o.available === undefined ? { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "auto", notes: [], manifest: { release: TARGET.release } } : o.available;
  // The updater judges the night: its clock and the owner's auto-update and timezone as last pushed.
  const clock = { t: new Date(o.now ?? "2026-12-07T03:00:00+04:00") };
  const hops = o.hops;
  const offered = async () => {
    const s = await store.read();
    const run = s?.phase === "good" ? s.to.release : s?.from?.release;
    return hops?.find((x) => !run || compareCore(x.release, run) > 0) ?? null;
  };
  const host = { auto: true };
  const api = createApi({
    store,
    chain: chainStore(DIR, fs),
    settings: async () => ({ auto_update: host.auto, timezone: "Asia/Dubai" }),
    now: () => clock.t,
    verify: async (release) => {
      if (!release || release === TARGET.release) return { manifest: TARGET, sha256: SHA };
      if (release === avail?.release) return { manifest: { ...TARGET, release }, sha256: avail.manifest_sha256 };
      throw new Refused("no such release");
    },
    selfUpdate: async () => {
      throw new Error("no updater binary to replace");
    },
    lock: async () => () => undefined,
    upgrade: async (m, r) => {
      o.updateStarted?.push(m.release);
      if (!hops) return state("good", { to: m, from: PREVIOUS, settled: true });
      const from = (await store.read())?.to ?? PREVIOUS;
      const run = state("good", { to: m, from, manifestSha256: r.sha256, nightly: r.nightly, attempt: clock.t.toISOString(), at: clock.t.toISOString() });
      await store.write(run);
      return run;
    },
    check: async () => (hops ? (avail = await offered()) : avail),
    available: () => avail,
    config: async (c) => (o.applied?.push(c), o.fail?.(c) ? { revision: c.revision, state: "failed", detail: "the route did not verify" } : { revision: c.revision, state: "applied" }),
    disk: async () => ({ free: 100e9, reserve: 15e9 }),
    moduleServices: async () => [],
    restart: async () => undefined,
  });
  const sent: unknown[] = [];
  const client = updaterClient(async (method, path, body) => {
    const res = await api.fetch(new Request(`http://updater${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    if (method === "POST" && path === "/update") sent.push(body);
    return { status: res.status, body: await res.json() };
  });
  // The run reopened and settled: what the updater writes at its end.
  const settle = async () => {
    const s = await store.read();
    if (s?.phase === "good") await store.write({ ...s, settled: true, at: clock.t.toISOString() });
  };
  return { client, store, api, sent, clock, host, fs, settle, set: (a: Available | null) => void (avail = a) };
}

test("saving auto_update off through the revision API pushes the host config once", async () => {
  const applied: Config[] = [];
  const p = pair({ applied });
  w = await settingsWorld({ updater: p.client });
  const rev = await w.rev("setting:auto_update");
  const r = await w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "auto_update" }, value: "off", base: rev }], "board");
  expect("kind" in r ? r.why : "saved").toBe("saved");
  await until("the updater to get the push", async () => applied.length > 0 || undefined);
  expect(applied).toHaveLength(1);
  expect(applied[0]).toMatchObject({ auto_update: "off", foreign_enabled: [] });
  // The updater's last result is what a restarted kernel reconciles from.
  expect((await p.client.status()).config).toMatchObject({ revision: applied[0]?.revision, state: "applied" });
  await until("the revision to settle", async () => (await w?.q("select host_state from core.revisions where id = $1", [applied[0]?.revision]))?.[0]?.host_state === "applied" || undefined);
  // The Settings page learns it settled from the log, not by polling the updater.
  expect((await w.q("select body from events.log where workspace_id = $1 and kind = 'settings.applied'", [w.ws])).map((e) => e.body)).toEqual([{ revision: applied[0]?.revision, state: "applied" }]);
}, 30_000);

const withCaps = (c: FullClient, capabilities: string[]): FullClient => ({ ...c, status: async () => ({ ...(await c.status()), capabilities }) });

test("telemetry is an owner host setting, on by default", async () => {
  w = await settingsWorld({});
  expect(w.core.settings.catalog(w.ws).decl("telemetry")?.decl).toMatchObject({ values: ["on", "off"], default: "on", apply: "host", writers: ["owner"] });
});

test("telemetry is pushed only to an updater that lists the capability", async () => {
  for (const [caps, expected] of [[[], undefined], [["telemetry"], false]] as const) {
    const applied: Config[] = [];
    const p = pair({ applied });
    w = await settingsWorld({ updater: withCaps(p.client, [...caps]) });
    const rev = await w.rev("setting:telemetry");
    const r = await w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "telemetry" }, value: "off", base: rev }], "board");
    expect("kind" in r ? r.why : "saved").toBe("saved");
    await until("the updater to get the push", async () => applied.length > 0 || undefined);
    expect(applied.at(-1)?.telemetry).toBe(expected);
    if (!caps.length) expect(Object.keys(applied.at(-1) ?? {})).not.toContain("telemetry");
    await w.close();
    w = undefined;
  }
}, 30_000);

test("a failed apply never undoes the owner's telemetry opt-out: its rollback still says off", async () => {
  const applied: Config[] = [];
  // The first push of the save fails on the server (its route), so the kernel rolls the revision back.
  let failed = false;
  const p = pair({ applied, fail: () => !failed && (failed = true) });
  w = await settingsWorld({ updater: withCaps(p.client, ["telemetry"]) });
  const r = await w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "telemetry" }, value: "off", base: await w.rev("setting:telemetry") }, { subject: { kind: "setting", key: "timezone" }, value: "Asia/Dubai", base: await w.rev("setting:timezone") }], "board");
  expect("kind" in r ? r.why : "saved").toBe("saved");
  await until("the rollback is pushed", async () => applied.length >= 2 || undefined);
  expect(applied.map((c) => c.telemetry)).toEqual(applied.map(() => false));
  expect(await w.value("telemetry")).toBe("off");
}, 30_000);

test("with the capability listed, the default pushes telemetry on", async () => {
  const applied: Config[] = [];
  const p = pair({ applied });
  w = await settingsWorld({ updater: withCaps(p.client, ["telemetry"]), hostStartup: true });
  await until("the startup push", async () => applied.length > 0 || undefined);
  expect(applied[0]?.telemetry).toBe(true);
}, 30_000);

function loop(p: ReturnType<typeof pair>, o: { deployed?: Deployed[]; auto?: boolean; platform?: boolean; now?: string; verdict?: "approve" | "reject"; failOpen?: boolean; refused?: { release: string; manifestSha256: string; kernel: string }; order?: string[] } = {}, shared = new Set<string>()) {
  const told: string[] = [];
  const reviewed: UpdateTarget[] = [];
  const seen = shared;
  const clock = p.clock;
  if (o.now) clock.t = new Date(o.now);
  p.host.auto = o.auto ?? true;
  const l = createUpdateLoop({
    client: p.client,
    review: async (t) => (reviewed.push(t), o.order?.push("review"), o.verdict === "reject" ? { decision: "reject", reason: "secret_exfiltration: posts the vault" } : { decision: "approve", reason: "clean", ...(o.failOpen ? { failOpen: true } : {}) }),
    owner: { once: async (id, text, kind) => void told.push(`${id}|${text}${kind === "info" ? "|info" : ""}`) },
    incidents: {
      raise: async (a) => void told.push(`raise:${a.cause}:${a.episode}|${a.text}${a.severity ? `|${a.severity}` : ""}`),
      resolve: async (a) => (told.push(`resolve:${a.cause}:${a.episode}|${a.evidence}`), true),
    },
    rebooted: async (id, text) => void told.push(`reboot:${id}|${text}`),
    modules: { check: async (a) => void o.order?.push(a.next ? `modules:${a.next.release}:${a.next.api}:${a.running}` : `modules:none:${a.running}`) },
    deployed: async (e) => void o.deployed?.push(e),
    refusals: {
      has: async (sha) => seen.has(sha),
      add: async (t) => void seen.add(t.manifestSha256),
      // The durable refusal: a target recorded when it was refused, read back by the next process (the shared set survives).
      latest: async () => (o.refused ?? (seen.has(SHA) ? { release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel } : undefined)
        ? { ...(o.refused ?? { release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel }), reason: "posts the vault", at: new Date("2026-12-06T03:00:00Z") }
        : undefined),
      clear: async (sha) => void seen.delete(sha),
    },
    platform: () => o.platform ?? false,
    now: () => clock.t,
  });
  return { l, told, reviewed, clock };
}

const retryOf = (after: string, attempts = 1) => ({ [TARGET.release]: { attempts, at: "2026-12-06T00:00:00.000Z", after } });

test("a waiting release's module API is checked against the install's own modules before the night reviews it, and never holds it", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started, available: { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "auto", notes: [], manifest: { release: TARGET.release, module_api: "3.0.0" } } });
  const order: string[] = [];
  const x = loop(p, { order });
  await x.l.tick();
  await p.api.idle();
  expect(order).toEqual([`modules:${TARGET.release}:3.0.0:${PREVIOUS.release}`, "review"]);
  expect(started).toEqual([TARGET.release]);
});

test("in the night window a due pull-only retry is reviewed and started again; before its backoff, and at the cap, nothing starts", async () => {
  const started: string[] = [];
  const p = pair({ failed: { last: "pulled" }, retries: retryOf("2026-12-06T22:00:00.000Z"), updateStarted: started });
  const x = loop(p);
  await x.l.tick();
  await p.api.idle();
  expect(started).toEqual([TARGET.release]);
  expect(x.reviewed).toHaveLength(1);
  // The night's filing says so to the updater: the updater enforces the same gate for an older kernel.
  expect(p.sent).toMatchObject([{ release: TARGET.release, nightly: true }]);
  // The same release and manifest the failed run took, so its record is the one this retry moves on.
  expect(x.reviewed[0]).toMatchObject({ release: TARGET.release, manifestSha256: SHA });

  const early: string[] = [];
  const e = pair({ failed: { last: "pulled" }, retries: retryOf("2026-12-07T22:00:00.000Z"), updateStarted: early });
  const y = loop(e);
  expect(await y.l.tick()).toBeUndefined();
  expect([y.reviewed.length, early.length]).toEqual([0, 0]);

  const capped: string[] = [];
  const c = pair({ failed: { last: "pulled" }, retries: retryOf("2026-12-06T22:00:00.000Z", 3), updateStarted: capped });
  const z = loop(c);
  await z.l.tick();
  expect([z.reviewed.length, capped.length]).toEqual([0, 0]);
});

test("Update now starts a pull-only release whatever its retry state; a night loop never re-files one that did not fail at the pull", async () => {
  const started: string[] = [];
  const p = pair({ failed: { last: "pulled" }, retries: retryOf("2026-12-07T22:00:00.000Z", 3), updateStarted: started });
  const x = loop(p);
  expect(await x.l.updateNow()).toBe(`updating to ${TARGET.release}`);
  await p.api.idle();
  expect(started).toEqual([TARGET.release]);
  // Update now is the owner's own request: the updater is told not to gate it.
  expect(p.sent).toMatchObject([{ release: TARGET.release, nightly: false }]);

  // A failure after the pull (something was stopped) has no retry record: the night leaves it for Update now.
  const other: string[] = [];
  const q = pair({ failed: { last: "prepared" }, updateStarted: other });
  const y = loop(q);
  await y.l.tick();
  expect([y.reviewed.length, other.length]).toEqual([0, 0]);
  expect(await y.l.updateNow()).toBe(`updating to ${TARGET.release}`);
  expect(other).toEqual([TARGET.release]);

  // A release that never failed here is still the night's to file, whatever an older release's failure left behind.
  const newest: string[] = [];
  const next = { release: "core-2099.1.1", kernel: "d".repeat(40), manifest_sha256: "d".repeat(64), upgrade: "auto" as const, notes: [], manifest: { release: "core-2099.1.1" } };
  const n = pair({ failed: { last: "prepared", attempt: "2026-12-06T00:00:00.000Z" }, retries: retryOf("2026-12-06T22:00:00.000Z"), available: next, updateStarted: newest });
  const w = loop(n);
  await w.l.tick();
  await n.api.idle();
  expect(newest).toEqual(["core-2099.1.1"]);
});

test("an updater incident goes to the fleet (critical ones say so), its recovery resolves it, and an entry with no cause stays the owner's", async () => {
  const p = pair({ available: null });
  await p.store.alert("service:caddy:123", "The caddy service has been stopped for over 5 minutes.", "alert", { cause: "service:caddy", episode: "123", severity: "critical" });
  await p.store.alert("model:responses:x/model:core-1.2.3", "After updating to core-1.2.3, the model x/model refuses requests", "alert", { cause: "model:responses:x/model", episode: "core-1.2.3" });
  await p.store.alert("service:caddy:123:resolved", "the caddy service is running again.", "resolved", { cause: "service:caddy", episode: "123" });
  await p.store.alert("firewall", "The firewall stopped the agents' computers.");
  const x = loop(p);
  await x.l.tick();
  await x.l.tick();
  expect(x.told).toEqual([
    "raise:service:caddy:123|The caddy service has been stopped for over 5 minutes.|critical",
    "raise:model:responses:x/model:core-1.2.3|After updating to core-1.2.3, the model x/model refuses requests",
    "resolve:service:caddy:123|the caddy service is running again.",
    "updater:firewall|The firewall stopped the agents' computers.",
  ]);
  expect((await p.store.alerts()).every((a) => a.acked)).toBe(true);
});

test("the host's idle reboot is the fleet's event and never the owner's notice, even with nobody to file it", async () => {
  const p = pair({ available: null });
  await p.store.alert("reboot:1", "The host rebooted itself.", "info");
  const x = loop(p);
  await x.l.tick();
  expect(x.told).toEqual(["reboot:reboot:1|The host rebooted itself."]);
  expect((await p.client.state()).alerts).toEqual([]);
});

test("a reboot that comes back on the old kernel reaches the owner, not only the fleet's reboot event", async () => {
  const p = pair({ available: null });
  const text = "The host rebooted to apply kernel 6.8.0-50 but came back running 6.8.0-45: the bootloader still selects the older kernel.";
  await p.store.alert("reboot:kernel:6.8.0-45:6.8.0-50", text);
  const x = loop(p);
  await x.l.tick();
  expect(x.told).toEqual([`updater:reboot:kernel:6.8.0-45:6.8.0-50|${text}`]);
  expect((await p.client.state()).alerts).toEqual([]);
});
test("an informational updater alert reaches the owner as an info notice, not a paging alert", async () => {
  const p = pair({ available: null });
  await p.store.alert("a1", "AidenHQ is updated to 1.2.3.", "info");
  await p.store.alert("a2", "The route failed");
  const x = loop(p);
  await x.l.tick();
  expect(x.told).toEqual(["updater:a1|AidenHQ is updated to 1.2.3.|info", "updater:a2|The route failed"]);
});

test("in the night window with auto-update on, the update is reviewed and started with the review", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started });
  const x = loop(p);
  await x.l.tick();
  await p.api.idle();
  expect(started).toEqual([TARGET.release]);
  expect(x.reviewed).toHaveLength(1);
  expect(x.reviewed[0]).toMatchObject({ release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel, running: { release: PREVIOUS.release, kernel: PREVIOUS.kernel } });
  expect(x.reviewed[0]?.compareUrl).toBe(`https://github.com/Aiden-HQ/AidenHQ/compare/${PREVIOUS.kernel}...${TARGET.kernel}`);
  expect(x.told).toEqual([]);
});

test("outside the window, or with auto-update off, nothing is reviewed or started; Update now does both at once", async () => {
  const all: string[] = [];
  for (const o of [{ now: "2026-12-07T14:00:00+04:00" }, { auto: false }]) {
    const started: string[] = [];
    const p = pair({ updateStarted: started });
    const x = loop(p, o);
    await x.l.tick();
    expect([x.reviewed.length, started.length]).toEqual([0, 0]);
    expect(await x.l.updateNow()).toBe(`updating to ${TARGET.release}`);
    await p.api.idle();
    expect(x.reviewed).toHaveLength(1);
    all.push(...started);
  }
  expect(all).toEqual([TARGET.release, TARGET.release]);
});

test("a platform-managed install finds and files no update, still delivers the updater's alerts, and Update now says who updates it", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started });
  const x = loop(p, { platform: true });
  await x.l.tick();
  await p.api.idle();
  expect([x.reviewed.length, started.length]).toEqual([0, 0]);
  expect(await x.l.updateNow()).toBe(PLATFORM_MANAGED);
  expect(await x.l.retryRefused()).toBe(PLATFORM_MANAGED);
  expect([x.reviewed.length, started.length]).toEqual([0, 0]);
});

test("over HTTP the kernel reaches the updater with its key, read per call; without it the updater refuses it", async () => {
  const p = pair();
  const dir = mkdtempSync(join(tmpdir(), "updater-key-"));
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, "k1\n");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (req.headers.get("authorization") === "Bearer k1" ? p.api.fetch(req) : Response.json({ error: "unauthorized" }, { status: 401 })) });
  try {
    const client = updaterClient(httpCall(`http://127.0.0.1:${server.port}/`, keyFile));
    expect((await client.state()).running).toBe(PREVIOUS.release);
    writeFileSync(keyFile, "wrong");
    await expect(client.state()).rejects.toThrow("refused the kernel's key (401)");
    // An updater without the instance pause (a self-hosted one) refuses it in words.
    writeFileSync(keyFile, "k1");
    expect(await client.hold("platform pause")).toEqual({ refused: "this host's updater has no instance pause" });
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto-update turned off while the review runs: nothing is started", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started });
  const l = createUpdateLoop({
    client: p.client,
    // The owner's auto-update off reaches the updater while the review runs.
    review: async () => ((p.host.auto = false), { decision: "approve", reason: "clean" }),
    owner: { once: async () => {} },
    incidents: { raise: async () => {}, resolve: async () => true },
    rebooted: async () => undefined,
    deployed: async () => {},
    refusals: { has: async () => false, add: async () => {}, latest: async () => undefined },
    now: () => new Date("2026-12-07T03:00:00+04:00"),
  });
  await l.tick();
  await p.api.idle();
  expect(started).toEqual([]);
});

test("a malice verdict refuses the update, pages nobody and is not reviewed again", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started });
  const x = loop(p, { verdict: "reject" });
  await x.l.tick();
  x.clock.t = new Date(x.clock.t.getTime() + 2 * 3_600_000);
  await x.l.tick();
  await x.l.tick();
  expect(started).toEqual([]);
  expect(x.reviewed).toHaveLength(1);
  expect(x.told).toEqual([]);
});

test("a manual release is never run by the loop, and Update now still says it needs the installer", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started, available: { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "manual", notes: [], manifest: { release: TARGET.release } } });
  const x = loop(p);
  // The hourly check never runs it; Update now cannot either: the updater refuses a manual release from the kernel, so the
  // owner reads the condition and that it stays pending, never a command to run.
  await x.l.tick();
  expect([started.length, x.reviewed.length]).toEqual([0, 0]);
  const manual = await x.l.updateNow();
  expect(manual).toBe(`${TARGET.release} is a manual upgrade and stays pending`);
  for (const banned of [/aidenhq-updater/, /sudo/, /as root/, /run it again/, /<release>/]) expect(manual).not.toMatch(banned);
  expect([started.length, x.reviewed.length]).toEqual([0, 0]);
});

test("the client reads the updater's refusal of an update it does not start", async () => {
  const p = pair();
  const client: FullClient = p.client;
  const r = await client.update({ release: "core-2099.1.1", nightly: false, review: { manifest_sha256: SHA, verdict: "approved" } });
  expect(r).toEqual({ refused: "no such release" });
});

test("Retry re-runs the refused update itself through the review as the owner's own request, whatever the hour and with auto-updates off", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started, available: { release: "core-2099.1.1", kernel: "d".repeat(40), manifest_sha256: "d".repeat(64), upgrade: "auto", notes: [], manifest: { release: "core-2099.1.1" } } });
  const refused = { release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel };
  // Outside the night window with auto-update off: the hourly path would do nothing, and the refusal is remembered.
  const seen = new Set([SHA]);
  const x = loop(p, { auto: false, now: "2026-12-07T14:00:00+04:00", refused }, seen);
  await x.l.tick();
  expect([x.reviewed.length, started.length]).toEqual([0, 0]);
  expect(await x.l.retryRefused()).toBe(`updating to ${TARGET.release}`);
  await p.api.idle();
  // The refused release and manifest, not the newest available one, and the review is told the owner asked for it.
  expect(started).toEqual([TARGET.release]);
  expect(x.reviewed).toHaveLength(1);
  expect(x.reviewed[0]).toMatchObject({ release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel, ownerRequested: true });
  // The retry settled the refusal: Settings offers no Retry for a release the updater started.
  expect(seen.has(SHA)).toBe(false);
  // Retry still goes through the review: a malice verdict refuses it again.
  const again = new Set([SHA]);
  const y = loop(pair({ updateStarted: [] }), { verdict: "reject", auto: false, refused }, again);
  expect(await y.l.retryRefused()).toContain("was refused");
  expect(y.reviewed[0]?.ownerRequested).toBe(true);
  expect(again.has(SHA)).toBe(true);
  // A reviewer that could not read the retry again (fail open) clears nothing: the refusal stands.
  const failed = new Set([SHA]);
  const w = loop(pair({ updateStarted: [] }), { auto: false, refused, failOpen: true }, failed);
  expect(await w.l.retryRefused()).toContain("the refusal stands");
  expect(w.reviewed[0]?.ownerRequested).toBe(true);
  expect(failed.has(SHA)).toBe(true);
  // Nothing refused: Retry says so and reviews nothing.
  const z = loop(pair());
  expect(await z.l.retryRefused()).toBe("nothing was refused");
  expect(z.reviewed).toEqual([]);
});

test("Retry names the refusal the owner saw: a newer one recorded since is never retried in its place", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started, available: null });
  const refused = { release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel };
  const x = loop(p, { auto: false, refused });
  expect(await x.l.retryRefused("b".repeat(64))).toContain("no longer the newest");
  expect([x.reviewed.length, started.length]).toEqual([0, 0]);
});

test("a refusal the running release already superseded is not retried, so Update now moves on", async () => {
  const started: string[] = [];
  // The updater runs a newer release than the one refused: the stale refusal is not re-run (it would only be refused as a
  // downgrade, leaving Update now stuck on it), so Update now takes the newest available update instead.
  const next = { release: "core-2099.1.1", kernel: "d".repeat(40), manifest_sha256: "d".repeat(64), upgrade: "auto" as const, notes: [], manifest: { release: "core-2099.1.1" } };
  const p = pair({ updateStarted: started, running: "core-2027.1.1", available: next });
  const x = loop(p, { auto: false, now: "2026-12-07T14:00:00+04:00", refused: { release: TARGET.release, manifestSha256: SHA, kernel: TARGET.kernel } });
  expect(await x.l.retryRefused()).toBe("nothing was refused");
  expect(await x.l.updateNow()).toBe(`updating to ${next.release}`);
  await p.api.idle();
  expect(x.reviewed[0]?.release).toBe(next.release);
  expect(started).toEqual([next.release]);
});

test("a refusal survives a kernel restart: the release is not reviewed, let alone installed, by a new process", async () => {
  const started: string[] = [];
  const p = pair({ updateStarted: started });
  const notices = new Set<string>();
  const first = loop(p, { verdict: "reject" }, notices);
  await first.l.tick();
  expect(first.reviewed).toHaveLength(1);
  // A new process: its in-memory refusals are gone, the durable one is not. The hourly check still refuses it (only the
  // owner's own Update now or Retry re-runs it); an approving reviewer is not asked.
  const second = loop(p, { verdict: "approve" }, notices);
  await second.l.tick();
  expect([second.reviewed.length, started.length]).toEqual([0, 0]);
  // Update now is the owner's own request: it re-runs the refused release, through the review.
  expect(await second.l.updateNow()).toBe(`updating to ${TARGET.release}`);
  await p.api.idle();
  expect(second.reviewed[0]).toMatchObject({ release: TARGET.release, ownerRequested: true });
  expect(started).toEqual([TARGET.release]);
});

test("the review is given the verified manifest", async () => {
  const p = pair();
  const x = loop(p);
  await x.l.updateNow();
  expect(x.reviewed[0]?.manifest).toEqual({ release: TARGET.release });
});

test("an accepted push whose answer can't be read stays pending; a refusal fails it", async () => {
  const answer = (status: number, body: unknown) => updaterClient(async () => ({ status, body }));
  const push = { revision: "r1", auto_update: "off" as const, timezone: null, exposure: null, foreign_enabled: [], foreign_env: {}, module_door: false, module_services: [], foreign_hold: [] };
  await expect(answer(200, null).config(push)).rejects.toThrow("can't be read");
  expect(await answer(422, null).config(push)).toMatchObject({ revision: "r1", state: "failed" });
});

test("a running, settled, healthy release is told once as deploy.settled; a failed or unsettled one says nothing", async () => {
  const told: Deployed[] = [];
  const good = loop(pair({ available: null }), { deployed: told, now: "2026-12-07T10:00:00Z" });
  await good.l.tick();
  expect(told).toEqual([{ release: PREVIOUS.release, product: PREVIOUS.kernel, previous: null, at: new Date("2026-12-07T10:00:00Z"), repo: PRODUCT_REPO }]);
  const quiet: Deployed[] = [];
  await loop(pair({ available: null, phase: "failed" }), { deployed: quiet }).l.tick();
  await loop(pair({ available: null, settled: false }), { deployed: quiet }).l.tick();
  expect(quiet).toEqual([]);
});

test("deploy.settled is one event per release however often it is filed", async () => {
  w = await settingsWorld({});
  const e = { release: PREVIOUS.release, product: PREVIOUS.kernel, previous: null, at: new Date("2026-12-07T10:00:00Z"), repo: PRODUCT_REPO };
  await fileDeploySettled(w.core.store, w.ws, e);
  await fileDeploySettled(w.core.store, w.ws, { ...e, at: new Date("2026-12-07T11:00:00Z") });
  await fileDeploySettled(w.core.store, w.ws, { ...e, release: "core-2026.12.20", product: TARGET.kernel, previous: PREVIOUS.kernel });
  const rows = await w.q("select source_id, body from events.log where workspace_id = $1 and kind = 'deploy.settled' order by position", [w.ws]);
  expect(rows.map((r) => r.source_id)).toEqual([`deploy.settled:${PREVIOUS.release}`, "deploy.settled:core-2026.12.20"]);
  expect(rows[0]?.body).toEqual({ release: PREVIOUS.release, product: PREVIOUS.kernel, previous: null, at: "2026-12-07T10:00:00.000Z", repo: PRODUCT_REPO });
});

// Three releases ahead of the running one: two required stops, then the newest, each with its own manifest.
const hop = (n: number): Available => {
  const release = `core-2026.12.${14 + n}`;
  return { release, kernel: String(n + 3).repeat(40), manifest_sha256: String(n + 3).repeat(64), upgrade: "auto", notes: [], manifest: { release } };
};
const [H0, H1, H2] = [hop(0), hop(1), hop(2)];
const HOPS = [H0, H1, H2];
const DUBAI = (hm: string) => `2026-12-07T${hm}:00+04:00`;

// One hop: the kernel that filed it is replaced while it runs, so each hop is a new kernel (and, after a self-update, a new
// updater) over the same host files. The new kernel's first poll comes before the run settles.
async function nextHop(p: ReturnType<typeof pair>, at: string, o: Parameters<typeof loop>[1] = {}, refusals?: Set<string>) {
  const q = pair({ fs: p.fs, hops: HOPS, now: at, updateStarted: [] });
  const x = loop(q, { now: at, ...o }, refusals);
  await x.l.tick();
  // Nothing is checked or filed while the run is unsettled: the hour is not spent on a request the updater would refuse busy.
  expect([q.sent.length, x.reviewed.length]).toEqual([0, 0]);
  await q.settle();
  await x.l.tick();
  await q.api.idle();
  return { q, x };
}

test("a host three releases behind reaches the newest in one night: each hop reviewed on its own, the last past 05:00", async () => {
  const p = pair({ hops: HOPS, now: DUBAI("04:20") });
  const first = loop(p, { now: DUBAI("04:20") });
  await first.l.tick();
  await p.api.idle();
  expect(p.sent).toMatchObject([{ release: H0.release, nightly: true, review: { manifest_sha256: H0.manifest_sha256 } }]);
  // The second hop opens inside the window; the third once it has closed: the chain the night started goes on.
  const second = await nextHop(p, DUBAI("04:45"));
  const third = await nextHop(p, DUBAI("05:20"));
  expect([...second.q.sent, ...third.q.sent]).toMatchObject([
    { release: H1.release, nightly: true, review: { manifest_sha256: H1.manifest_sha256 } },
    { release: H2.release, nightly: true, review: { manifest_sha256: H2.manifest_sha256 } },
  ]);
  expect([...second.x.reviewed, ...third.x.reviewed].map((t) => [t.release, t.manifestSha256, t.ownerRequested ?? false])).toEqual([
    [H1.release, H1.manifest_sha256, false],
    [H2.release, H2.manifest_sha256, false],
  ]);
  // On the newest: settled, nothing more is offered.
  const last = pair({ fs: p.fs, hops: HOPS, now: DUBAI("05:50") });
  await last.settle();
  const done = loop(last, { now: DUBAI("05:50") });
  await done.l.tick();
  expect((await last.client.state()).running).toBe(H2.release);
  expect(last.sent).toEqual([]);
});

test("a chain ends at a failed hop, a refused hop, automatic updates turned off, or hours after its last hop", async () => {
  // A failed hop: the next release waits for its own night (or Update now), even with the night's chain fresh.
  const failed = pair({ hops: HOPS, now: DUBAI("04:50") });
  await loop(failed, { now: DUBAI("04:50") }).l.tick();
  await failed.api.idle();
  const run = await failed.store.read();
  if (run?.phase !== "good") throw new Error("the hop did not record its run");
  await failed.store.write(state("failed", { to: run.to, from: run.from, attempt: run.attempt, why: "prepared: the kernel did not start", last: "prepared", at: new Date(DUBAI("05:05")).toISOString() }));
  const afterFail = pair({ fs: failed.fs, hops: HOPS, now: DUBAI("05:10") });
  const f = loop(afterFail, { now: DUBAI("05:10") });
  await f.l.tick();
  expect([afterFail.sent.length, f.reviewed.length]).toEqual([0, 0]);
  expect((await afterFail.client.state()).night).toMatchObject({ due: false, why: "waiting for the night window" });

  // Automatic updates turned off while the chain runs: the next hop waits.
  const off = pair({ hops: HOPS, now: DUBAI("04:50") });
  await loop(off, { now: DUBAI("04:50") }).l.tick();
  await off.api.idle();
  const offHop = pair({ fs: off.fs, hops: HOPS, now: DUBAI("05:10") });
  await offHop.settle();
  const o = loop(offHop, { now: DUBAI("05:10"), auto: false });
  await o.l.tick();
  expect([offHop.sent.length, o.reviewed.length]).toEqual([0, 0]);
  expect((await offHop.client.state()).night).toMatchObject({ due: false, why: "automatic updates are off" });
  // The owner's push that turned them off ends the chain: turned on again soon after, the next release waits for its night.
  offHop.host.auto = false;
  await offHop.api.fetch(new Request("http://updater/config", { method: "PUT", body: JSON.stringify({ revision: "r-off", auto_update: "off", timezone: "Asia/Dubai", exposure: "tailnet", foreign_enabled: [] }) }));
  offHop.host.auto = true;
  expect((await offHop.client.state()).night).toMatchObject({ due: false, why: "waiting for the night window" });

  // A check while a hop still runs reads that hop as running and finds nothing newer: the hop's chain is not ended by it.
  const busy = pair({ hops: [H0], now: DUBAI("04:50") });
  await loop(busy, { now: DUBAI("04:50") }).l.tick();
  await busy.api.idle();
  await busy.client.check();
  const busyHop = pair({ fs: busy.fs, hops: [H0, H1], now: DUBAI("05:10") });
  await busyHop.settle();
  await busyHop.client.check();
  expect((await busyHop.client.state()).night).toMatchObject({ due: true, why: "continuing the night's updates to the newest release" });

  // A request whose run never started (its updater replacement failed) leaves its record over the run before: that run's
  // success does not carry the request's chain on.
  const stale = pair({ hops: HOPS, now: DUBAI("04:50") });
  await loop(stale, { now: DUBAI("04:50") }).l.tick();
  await stale.api.idle();
  const staleHop = pair({ fs: stale.fs, hops: HOPS, now: DUBAI("05:10") });
  await staleHop.settle();
  await chainStore(DIR, stale.fs).write({ by: "owner", release: H1.release, manifest_sha256: H1.manifest_sha256 });
  expect((await staleHop.client.state()).night).toMatchObject({ due: false, owner: false, why: "waiting for the night window" });

  // A refused hop is told once and never filed or reviewed again; with nothing filed, the chain lapses.
  const refusals = new Set<string>();
  const ref = pair({ hops: HOPS, now: DUBAI("04:50") });
  await loop(ref, { now: DUBAI("04:50") }).l.tick();
  await ref.api.idle();
  const r = await nextHop(ref, DUBAI("05:10"), { verdict: "reject" }, refusals);
  expect([r.q.sent.length, r.x.reviewed.length]).toEqual([0, 1]);
  r.x.clock.t = new Date(DUBAI("06:20"));
  await r.x.l.tick();
  expect([r.q.sent.length, r.x.reviewed.length]).toEqual([0, 1]);
  // Hours after the last hop settled, a newly published release is the next night's, not the chain's.
  const late = pair({ fs: ref.fs, hops: [H0, H2], now: DUBAI("08:00") });
  const l = loop(late, { now: DUBAI("08:00") });
  await l.l.tick();
  expect([late.sent.length, l.reviewed.length]).toEqual([0, 0]);
  expect((await late.client.state()).night).toMatchObject({ due: false, why: "waiting for the night window" });
});

test("Update now takes the whole chain to the newest, whatever the hour and with automatic updates off, across each hop's restart", async () => {
  const p = pair({ hops: HOPS, now: DUBAI("14:00") });
  const x = loop(p, { now: DUBAI("14:00"), auto: false });
  expect(await x.l.updateNow()).toBe(`updating to ${H0.release}`);
  await p.api.idle();
  // The restarted updater and kernel carry the owner's request on from the run it recorded: no second Update now.
  const second = await nextHop(p, DUBAI("14:20"), { auto: false });
  const third = await nextHop(p, DUBAI("14:40"), { auto: false });
  expect([...p.sent, ...second.q.sent, ...third.q.sent]).toMatchObject(HOPS.map((h) => ({ release: h.release, nightly: false, chain: true, review: { manifest_sha256: h.manifest_sha256 } })));
  expect([...x.reviewed, ...second.x.reviewed, ...third.x.reviewed].map((t) => t.manifestSha256)).toEqual(HOPS.map((h) => h.manifest_sha256));
  // On the newest, the settled kernel's check finds nothing waiting: the chain ends, so a release promoted soon after waits
  // for the owner (automatic updates are off).
  const last = pair({ fs: p.fs, hops: HOPS, now: DUBAI("15:00") });
  await last.settle();
  const done = loop(last, { now: DUBAI("15:00"), auto: false });
  await done.l.tick();
  const later = pair({ fs: p.fs, hops: [...HOPS, hop(3)], now: DUBAI("15:10") });
  const l = loop(later, { now: DUBAI("15:10"), auto: false });
  await l.l.tick();
  expect([(await later.client.state()).running, later.sent.length, l.reviewed.length]).toEqual([H2.release, 0, 0]);
  expect((await later.client.state()).night).toMatchObject({ due: false, why: "automatic updates are off" });
});

test("the owner's Retry installs only the release it retries: it opens no chain", async () => {
  const refusals = new Set<string>([H0.manifest_sha256]);
  const p = pair({ hops: HOPS, now: DUBAI("14:00") });
  const x = loop(p, { now: DUBAI("14:00"), auto: false, refused: { release: H0.release, manifestSha256: H0.manifest_sha256, kernel: H0.kernel } }, refusals);
  await p.client.check();
  expect(await x.l.retryRefused(H0.manifest_sha256)).toBe(`updating to ${H0.release}`);
  await p.api.idle();
  expect(p.sent).toMatchObject([{ release: H0.release, nightly: false }]);
  expect(p.sent[0]).not.toHaveProperty("chain");
  const q = pair({ fs: p.fs, hops: HOPS, now: DUBAI("14:20") });
  await q.settle();
  const y = loop(q, { now: DUBAI("14:20"), auto: false });
  await y.l.tick();
  expect([q.sent.length, y.reviewed.length]).toEqual([0, 0]);
});

test("a release the night does not start is noted with why; a wait for the night window and Update now are not", async () => {
  const noted: string[] = [];
  observeUpdateBlocks((to, ...why) => noted.push([to, ...why].filter(Boolean).join(" ")));
  try {
    const waiting = { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "manual" as const, notes: [], manifest: { release: TARGET.release } };
    const manual = loop(pair({ available: waiting }));
    await manual.l.tick();
    await manual.l.updateNow();
    expect(noted.splice(0)).toEqual([`${TARGET.release} manual_upgrade`]);
    // With automatic updates off nothing is held back from starting.
    await loop(pair({ available: waiting }), { auto: false }).l.tick();
    expect(noted).toEqual([]);
    await loop(pair({}), { verdict: "reject" }).l.tick();
    expect(noted.splice(0)).toEqual([`${TARGET.release} review_refused secret_exfiltration`]);
    // Past the retry cap the night never files it again, whatever the hour.
    await loop(pair({ failed: { last: "pulled" }, retries: retryOf("2026-12-06T22:00:00.000Z", 3) }), { now: "2026-12-07T12:00:00+04:00" }).l.tick();
    expect(noted.splice(0)).toEqual([`${TARGET.release} retry_requires_owner`]);
    await loop(pair({}), { now: "2026-12-07T12:00:00+04:00" }).l.tick();
    expect(noted).toEqual([]);
  } finally {
    observeUpdateBlocks(undefined);
  }
});
