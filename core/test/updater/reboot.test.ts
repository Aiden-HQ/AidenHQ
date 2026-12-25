// The idle reboot (`wire().reboot.step`, asked once a minute): what it decides from the flag, the window, the packages and the kernel's
// work, and what it records and never does. A fake host answers systemctl, lslocks and docker; a fake kernel answers /v1/busy and
// /v1/drain; the clock is the test's.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { machine, ok, failed } from "./wire-world.ts";
import { state } from "./world.ts";

const WINDOW = Date.UTC(2026, 11, 10, 3, 30);
const DRAIN_MS = 2 * 60_000;

type Opts = {
  needed?: number | null;
  busy?: number | undefined;
  // Called on the nth package probe (1 is the first look); the second is the recheck just before the shutdown is queued.
  onPackageProbe?: (nth: number, clock: { t: number }) => boolean | void;
  onBusyRead?: (nth: number) => number | undefined | void;
  rebootFails?: boolean;
  locks?: { code: number; out: string };
  flockFails?: boolean;
  runnerJob?: boolean;
  boot?: string;
  kernels?: { running: string; installed: { version: string; since: number }[]; compare: (a: string, b: string) => number };
};

function world(o: Opts = {}) {
  let probes = 0;
  let reads = 0;
  const calls: string[] = [];
  const rec = (name: string, r = ok()) => (calls.push(name), r);
  const clockRef = { t: 0 };
  const m = machine({
    start: WINDOW,
    exec: (argv) => {
      const at = argv.join(" ");
      if (at.startsWith("systemctl is-active")) {
        if (argv[2] === "apt-daily.service") probes++;
        const busy = argv[2] === "apt-daily.service" ? o.onPackageProbe?.(probes, clockRef) === true : false;
        return ok(busy ? "active\n" : "inactive\n");
      }
      if (at.startsWith("lslocks")) return o.locks ? { code: o.locks.code, out: o.locks.out, err: "" } : ok("PATH\n");
      if (at.startsWith("flock")) return o.flockFails ? failed("locked") : ok();
      if (at.startsWith("systemctl stop")) return rec("stop-package-timers");
      if (at.startsWith("systemctl start")) return rec("start-package-timers");
      if (at === "systemctl reboot") return rec("reboot", o.rebootFails ? failed("no systemd") : ok());
      if (at.startsWith("docker ps")) return ok(o.runnerJob ? "r1\n" : "");
      if (at === "docker top r1") return ok("UID PID CMD\nroot 1 Runner.Worker\n");
      if (argv.includes("--force-recreate") && argv.includes("kernel")) return rec("resume");
      if (argv.includes("ps") && argv.includes("-q")) return ok("abc123\n");
      if (argv[0] === "docker" && argv[1] === "inspect") return ok("{}");
      return undefined;
    },
    http: (url, init) => {
      if (url.endsWith("/v1/busy")) {
        const n = o.busy === undefined && !("busy" in o) ? 0 : o.busy;
        const override = o.onBusyRead?.(++reads);
        const value = override === undefined ? n : override;
        return value === undefined ? undefined : { status: 200, body: JSON.stringify({ busy: value }) };
      }
      if (url.endsWith("/v1/drain") && init.method === "POST") return (calls.push("drain"), { status: 200 });
      return undefined;
    },
    opts: { kernels: () => o.kernels ?? null, rebootFlag: () => (o.needed === undefined ? m.clock.t - 60_000 : o.needed), bootId: () => (o.boot ?? "boot-a") },
  });
  clockRef.t = m.clock.t;
  // Package probes may move the clock (a window that closes while the host is checked).
  Object.defineProperty(clockRef, "t", { get: () => m.clock.t, set: (v: number) => void (m.clock.t = v) });
  const mark = join(m.dir, "reboot-drain");
  return { ...m, calls, step: () => m.w.reboot.step(), mark, readMark: () => (existsSync(mark) ? readFileSync(mark, "utf8").trim() : null), probesRun: () => probes, busyReads: () => reads };
}

test("an idle host in the window reboots once, holds the lock, and tells the fleet (an info alert the kernel files as an event) after it is queued", async () => {
  const x = world();
  const before = x.clock.t;
  expect(await x.step()).toBe("reboot");
  expect(x.calls).toEqual(["stop-package-timers", "reboot"]);
  // The hold that keeps the lock until the shutdown arrives is five minutes.
  expect(x.clock.t - before).toBe(5 * 60_000);
  const alerts = await x.w.store.alerts();
  expect(alerts.map((a) => a.kind)).toEqual(["info"]);
  expect(alerts[0]?.id).toStartWith("reboot:");
});

test("no flag, a package run, a busy host, an unreadable kernel or a closed window never reboots", async () => {
  for (const o of [{ needed: null }, { onPackageProbe: () => true }, { busy: 2 }, { busy: undefined }, { runnerJob: true }]) {
    const x = world(o);
    await x.step();
    expect(x.calls.filter((c) => c === "reboot")).toEqual([]);
  }
  const closed = world();
  closed.clock.t = Date.UTC(2026, 11, 10, 12, 0);
  await closed.step();
  expect(closed.calls).toEqual([]);
});

test("never while an update or an apply holds the updater", async () => {
  const x = world();
  await x.w.store.write(state("migrated", { dumpDue: true, dumped: true }));
  expect(await x.step()).toBe("wait");
  expect(x.calls).toEqual([]);
});

test("a dpkg lock held as a POSIX record lock is found, though a flock probe cannot see it; without lslocks the flock probe decides", async () => {
  const posix = world({ locks: { code: 0, out: "PATH\n/var/lib/dpkg/lock-frontend (deleted)\n" } });
  expect(await posix.step()).toBe("wait");
  expect(posix.calls.filter((c) => c === "reboot")).toEqual([]);
  const other = world({ locks: { code: 0, out: "PATH\n/var/lib/apt/lists/lock\n" } });
  expect(await other.step()).toBe("reboot");
  const noLslocks = world({ locks: { code: 1, out: "" }, flockFails: true });
  expect(await noLslocks.step()).toBe("wait");
  const free = world({ locks: { code: 1, out: "" } });
  expect(await free.step()).toBe("reboot");
});

test("work or a package run that starts while the host is being checked is waited for, never cut off; so is a window that closes", async () => {
  const pkg = world({ onPackageProbe: (n) => n > 1 });
  expect(await pkg.step()).toBe("wait");
  // The timers stopped before the check come back: a reboot that does not happen must not leave them off.
  expect(pkg.calls).toEqual(["stop-package-timers", "start-package-timers"]);
  const work = world({ onBusyRead: (n) => (n > 1 ? 2 : undefined) });
  expect(await work.step()).toBe("wait");
  expect(work.calls).toEqual(["stop-package-timers", "start-package-timers"]);
  const closing = world({ onPackageProbe: (n, clock) => void (n > 1 && (clock.t = Date.UTC(2026, 11, 10, 5, 1))) });
  expect(await closing.step()).toBe("wait");
  expect(closing.calls).toEqual(["stop-package-timers", "start-package-timers"]);
});

test("outside the quiet window the tick skips the package and busy probes", async () => {
  const x = world();
  x.clock.t = Date.UTC(2026, 11, 10, 12, 0);
  expect(await x.step()).toBe("wait");
  expect(x.probesRun()).toBe(0);
  expect(x.busyReads()).toBe(0);
  expect(x.calls).toEqual([]);
});

test("the window is 03:00-05:00 in the owner's timezone, and an unknown zone reads as UTC", async () => {
  const dubai = world({ needed: Date.UTC(2026, 11, 9, 20, 0) });
  dubai.clock.t = Date.UTC(2026, 11, 9, 23, 30);
  dubai.w.cfg.write({ ...dubai.w.cfg.read(), timezone: "Asia/Dubai" });
  expect(await dubai.step()).toBe("reboot");
  const utc = world({ needed: Date.UTC(2026, 11, 9, 20, 0) });
  utc.clock.t = Date.UTC(2026, 11, 9, 23, 30);
  expect(await utc.step()).toBe("wait");
  const edge = (h: number, min: number, zone?: string) => {
    const x = world({ needed: Date.UTC(2026, 11, 9, 1, 0) });
    x.clock.t = Date.UTC(2026, 11, 10, h, min);
    if (zone) x.w.cfg.write({ ...x.w.cfg.read(), timezone: zone });
    return x.step();
  };
  expect(await edge(5, 0)).toBe("wait");
  expect(await edge(3, 0)).toBe("reboot");
  expect(await edge(4, 59, "Not/AZone")).toBe("reboot");
});

test("a host blocked for 24 h drains at the next window, then reboots when idle or at the two-minute deadline", async () => {
  let busy: number | undefined = 3;
  const x = world({ needed: Date.UTC(2026, 11, 9, 3, 0), onBusyRead: () => busy });
  expect(await x.step()).toBe("drain");
  expect(x.calls).toEqual(["drain"]);
  expect(x.readMark()).toBe(`${x.clock.t} boot-a`);
  x.minutes(1);
  expect(await x.step()).toBe("wait");
  busy = 0;
  expect(await x.step()).toBe("reboot");
  busy = 3;
  const late = world({ needed: Date.UTC(2026, 11, 9, 3, 0), onBusyRead: () => 3 });
  await late.step();
  late.clock.t += DRAIN_MS - 1;
  expect(await late.step()).toBe("wait");
  late.clock.t += 1;
  expect(await late.step()).toBe("reboot");
});

test("a drain left behind (the window closed, the flag gone, or the updater restarted) restarts the kernel instead of rebooting", async () => {
  const closed = world({ busy: 0, needed: Date.UTC(2026, 11, 9, 3, 0) });
  writeFileSync(closed.mark, `${Date.UTC(2026, 11, 10, 4, 58)} boot-a\n`);
  closed.clock.t = Date.UTC(2026, 11, 10, 5, 1);
  expect(await closed.step()).toBe("abandon");
  expect(closed.calls).toEqual(["resume"]);
  expect(closed.readMark()).toBeNull();
  const gone = world({ needed: null });
  writeFileSync(gone.mark, `${Date.UTC(2026, 11, 10, 3, 29)} boot-a\n`);
  expect(await gone.step()).toBe("abandon");
  expect(gone.calls).toEqual(["resume"]);
});

test("a drain marker written under a previous boot is the reboot that happened, not an abandoned drain", async () => {
  const x = world({ needed: null });
  writeFileSync(x.mark, `${Date.UTC(2026, 11, 10, 3, 29)} boot-before\n`);
  expect(await x.step()).toBe("none");
  expect(x.calls).toEqual([]);
  expect(x.readMark()).toBeNull();
  // The same marker on this boot is an abandoned drain: the kernel is given its work back.
  const same = world({ needed: null });
  writeFileSync(same.mark, `${Date.UTC(2026, 11, 10, 3, 29)} boot-a\n`);
  expect(await same.step()).toBe("abandon");
  expect(same.calls).toEqual(["resume"]);
  expect(same.readMark()).toBeNull();
});

test("a reboot that fails is not told, restarts the package timers, and gives a drained kernel its work back", async () => {
  const x = world({ rebootFails: true });
  expect(await x.step()).toBe("wait");
  expect(x.calls).toEqual(["stop-package-timers", "reboot", "start-package-timers"]);
  expect(await x.w.store.alerts()).toEqual([]);
  const drained = world({ rebootFails: true, busy: 0, needed: Date.UTC(2026, 11, 9, 3, 0) });
  writeFileSync(drained.mark, `${Date.UTC(2026, 11, 10, 3, 29)} boot-a\n`);
  await drained.step();
  expect(drained.calls).toEqual(["stop-package-timers", "reboot", "resume", "start-package-timers"]);
  expect(drained.readMark()).toBeNull();
});

// Debian installs a kernel without writing the flag: a kernel newer than the running one is a pending reboot, once per pair.
const order = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};
const installed = [{ version: "6.8.0.50", since: WINDOW - 3_600_000 }, { version: "6.8.0.51", since: WINDOW - 7_200_000 }, { version: "6.8.0.52", since: WINDOW - 60_000 }];

test("a kernel newer than the running one is a pending reboot, though no flag was written", async () => {
  const x = world({ needed: null, kernels: { running: "6.8.0.51", installed, compare: order } });
  expect(await x.step()).toBe("reboot");
  expect(x.calls).toContain("reboot");
  // The newest installed kernel is the running one: nothing pending.
  const current = world({ needed: null, kernels: { running: "6.8.0.52", installed, compare: order } });
  expect(await current.step()).toBe("none");
});

test("a kernel pair already rebooted for, where the boot came back on the same kernel, is told once and not rebooted again", async () => {
  const x = world({ needed: null, kernels: { running: "6.8.0.51", installed, compare: order } });
  expect(await x.step()).toBe("reboot");
  // The machine came back on the same kernel: the pair was recorded by the reboot, so the next tick tells the owner and waits.
  x.calls.length = 0;
  x.clock.t = WINDOW + 24 * 3_600_000;
  expect(await x.step()).toBe("none");
  expect(x.calls).toEqual([]);
  await new Promise((r) => setImmediate(r));
  expect((await x.w.store.alerts()).some((a) => a.id === "reboot:kernel:6.8.0.51:6.8.0.52")).toBe(true);
});
