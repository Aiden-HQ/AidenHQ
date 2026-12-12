// The idle reboot's decision (needs a reboot x idle x window x blocked too long) and its steps: what it records and what it never does.
import { expect, test } from "bun:test";
import { BLOCKED_MS, REBOOT_DRAIN_MS, REBOOT_WINDOW, createReboot, decideReboot, fileStore, inHours, kernelRebootTried, newerKernel, packageLocked, type RebootDeps } from "../../src/updater/index.ts";
import { memFs } from "./world.ts";

const base = { needed: true, updating: false, inWindow: true, busy: 0 as number | undefined, neededFor: 1000, drainedFor: null as number | null };

test("decideReboot: every combination of needed, updating, window, busy and blocked time", () => {
  expect(decideReboot({ ...base, needed: false })).toBe("none");
  expect(decideReboot({ ...base, needed: false, busy: 3, inWindow: false })).toBe("none");
  // Never under an update or an apply, whatever else is true.
  expect(decideReboot({ ...base, updating: true })).toBe("wait");
  expect(decideReboot({ ...base, updating: true, neededFor: 5 * BLOCKED_MS })).toBe("wait");
  // Idle in the window: reboot. Idle outside it: wait.
  expect(decideReboot(base)).toBe("reboot");
  expect(decideReboot({ ...base, inWindow: false })).toBe("wait");
  // Busy: wait, until blocked for 24 h; then drain (in the window only).
  expect(decideReboot({ ...base, busy: 2 })).toBe("wait");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS - 1 })).toBe("wait");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS })).toBe("drain");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS, inWindow: false })).toBe("wait");
  // An unreadable kernel is never idle; it takes the forced path once blocked long enough.
  expect(decideReboot({ ...base, busy: undefined })).toBe("wait");
  expect(decideReboot({ ...base, busy: undefined, neededFor: BLOCKED_MS })).toBe("drain");
  // Draining: reboot once idle or at the grace; wait before; never under an update.
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS, drainedFor: 1000 })).toBe("wait");
  expect(decideReboot({ ...base, busy: 0, neededFor: BLOCKED_MS, drainedFor: 1000 })).toBe("reboot");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS, drainedFor: REBOOT_DRAIN_MS - 1 })).toBe("wait");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS, drainedFor: REBOOT_DRAIN_MS })).toBe("reboot");
  expect(decideReboot({ ...base, busy: 2, neededFor: BLOCKED_MS, drainedFor: REBOOT_DRAIN_MS, updating: true })).toBe("wait");
  // A drain the window's end or the flag's disappearance leaves behind is abandoned, never rebooted outside the window.
  expect(decideReboot({ ...base, busy: 0, neededFor: BLOCKED_MS, drainedFor: 1000, inWindow: false })).toBe("abandon");
  expect(decideReboot({ ...base, needed: false, drainedFor: 1000 })).toBe("abandon");
});

test("the window is 03:00-05:00 in the owner's timezone, and an unknown zone reads as UTC", () => {
  const at = Date.UTC(2026, 11, 9, 23, 30); // 23:30 UTC = 03:30 in Dubai
  expect(inHours(at, "Asia/Dubai", REBOOT_WINDOW)).toBe(true);
  expect(inHours(at, "UTC", REBOOT_WINDOW)).toBe(false);
  expect(inHours(Date.UTC(2026, 11, 9, 5, 0), "UTC", REBOOT_WINDOW)).toBe(false);
  expect(inHours(Date.UTC(2026, 11, 9, 3, 0), "UTC", REBOOT_WINDOW)).toBe(true);
  expect(inHours(Date.UTC(2026, 11, 9, 4, 59), "Not/AZone", REBOOT_WINDOW)).toBe(true);
});

test("a kernel newer than the running one is a pending reboot (Debian installs one without writing the flag)", () => {
  const order = (a: string, b: string) => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  const installed = [
    { version: "6.8.0.50", since: 100 },
    { version: "6.8.0.51", since: 200 },
    { version: "6.8.0.52", since: 300 },
  ];
  expect(newerKernel("6.8.0.51", installed, order)).toEqual({ version: "6.8.0.52", since: 300 });
  expect(newerKernel("6.8.0.52", installed, order)).toBeNull();
  expect(newerKernel("6.8.0.49", installed, order)).toEqual({ version: "6.8.0.52", since: 300 });
});

test("a dpkg lock held as a POSIX record lock is found, though a flock probe cannot see it", () => {
  expect(packageLocked("PATH\n/var/lib/dpkg/lock-frontend\n")).toBe(true);
  expect(packageLocked("/var/lib/dpkg/lock\n")).toBe(true);
  expect(packageLocked("PATH\n/var/lib/dpkg/lock-frontend (deleted)\n")).toBe(true);
  expect(packageLocked("PATH\n/var/lib/apt/lists/lock\n")).toBe(false);
  expect(packageLocked("")).toBe(false);
});

test("a kernel pair already rebooted for, where the boot came back on the same kernel, is not rebooted again", () => {
  expect(kernelRebootTried("6.8.0-50", "6.8.0-51", "6.8.0-50 6.8.0-51\n")).toBe(true);
  expect(kernelRebootTried("6.8.0-50", "6.8.0-52", "6.8.0-50 6.8.0-51\n")).toBe(false);
  expect(kernelRebootTried("6.8.0-51", "6.8.0-51", "6.8.0-50 6.8.0-51\n")).toBe(false);
});

function world(o: { busy?: number | undefined; busyAfterProbe?: number; since?: number | null; locked?: boolean; rebootFails?: boolean; packages?: boolean; packagesAfterProbe?: boolean; closeWindowWhileChecking?: boolean; mark?: number | null; markBoot?: string; boot?: string } = {}) {
  const store = fileStore("/var/lib/aidenhq/updater", memFs([]));
  const calls: string[] = [];
  const clock = { t: Date.UTC(2026, 11, 10, 3, 30) };
  const w = { busy: "busy" in o ? o.busy : 0, since: o.since === undefined ? clock.t - 60_000 : o.since, locked: o.locked ?? false, boot: o.boot ?? "boot-a", mark: null as { at: number; boot: string } | null };
  w.mark = o.mark == null ? null : { at: o.mark, boot: o.markBoot ?? w.boot };
  let packageChecks = 0;
  let busyChecks = 0;
  let probes = 0;
  const deps: RebootDeps = {
    store, now: () => clock.t, zone: () => "UTC", needed: () => w.since,
    busy: async () => {
      probes += 1;
      busyChecks += 1;
      return o.busyAfterProbe !== undefined && busyChecks > 1 ? o.busyAfterProbe : w.busy;
    },
    packages: async () => {
      probes += 1;
      packageChecks += 1;
      if (o.closeWindowWhileChecking === true && packageChecks > 1) clock.t = Date.UTC(2026, 11, 10, 5, 1);
      return o.packagesAfterProbe === true ? packageChecks > 1 : o.packages ?? false;
    },
    stopPackageTimers: async () => void calls.push("stop-package-timers"),
    startPackageTimers: async () => void calls.push("start-package-timers"),
    drain: async () => void calls.push("drain"),
    resume: async () => void calls.push("resume"),
    boot: () => w.boot,
    mark: { read: () => w.mark, write: (at) => void (w.mark = at === null ? null : { at, boot: w.boot }) },
    locked: async (fn) => {
      if (w.locked) return "busy";
      await fn();
      return "ran";
    },
    reboot: async () => {
      calls.push("reboot");
      if (o.rebootFails) throw new Error("no systemd");
    },
    hold: async () => void calls.push("hold"),
    log: () => undefined,
  };
  return { reboot: createReboot(deps), calls, clock, w, store, probes };
}

test("an idle host in the window reboots once, holds the lock, and tells the fleet (an info alert the kernel files as an event) after it is queued", async () => {
  const x = world();
  await x.reboot.step();
  expect(x.calls).toEqual(["stop-package-timers", "reboot", "hold"]);
  const alerts = await x.store.alerts();
  expect(alerts.map((a) => a.kind)).toEqual(["info"]);
  expect(alerts[0]?.id).toStartWith("reboot:");
});

test("no flag, a held lock, a package run, a busy host or a closed window never reboots", async () => {
  for (const o of [{ since: null }, { locked: true }, { packages: true }, { busy: 2 }, { busy: undefined }]) {
    const x = world(o);
    await x.reboot.step();
    expect(x.calls).toEqual([]);
  }
  const closed = world();
  closed.clock.t = Date.UTC(2026, 11, 10, 12, 0);
  await closed.reboot.step();
  expect(closed.calls).toEqual([]);
});

test("a package run that starts while the host is being checked is waited for, never cut off", async () => {
  const x = world({ packagesAfterProbe: true });
  expect(await x.reboot.step()).toBe("wait");
  // The timers stopped before the check come back: a reboot that does not happen must not leave them off.
  expect(x.calls).toEqual(["stop-package-timers", "start-package-timers"]);
});

test("work that starts while the host is being checked is waited for, never cut off", async () => {
  const x = world({ busyAfterProbe: 2 });
  expect(await x.reboot.step()).toBe("wait");
  expect(x.calls).toEqual(["stop-package-timers", "start-package-timers"]);
});

test("a quiet window that closes while the host is being checked never reboots", async () => {
  const x = world({ closeWindowWhileChecking: true });
  expect(await x.reboot.step()).toBe("wait");
  expect(x.calls).toEqual(["stop-package-timers", "start-package-timers"]);
});

test("outside the quiet window the tick skips the package and busy probes", async () => {
  const x = world();
  x.clock.t = Date.UTC(2026, 11, 10, 12, 0);
  expect(await x.reboot.step()).toBe("wait");
  expect(x.probes).toBe(0);
  expect(x.calls).toEqual([]);
});

test("a host blocked for 24 h drains at the next window, then reboots when idle or at the two-minute deadline", async () => {
  const x = world({ busy: 3, since: Date.UTC(2026, 11, 9, 3, 0) });
  expect(await x.reboot.step()).toBe("drain");
  expect(x.calls).toEqual(["drain"]);
  expect(x.w.mark).toEqual({ at: x.clock.t, boot: "boot-a" });
  x.clock.t += 60_000;
  expect(await x.reboot.step()).toBe("wait");
  x.w.busy = 0;
  expect(await x.reboot.step()).toBe("reboot");
  const late = world({ busy: 3, since: Date.UTC(2026, 11, 9, 3, 0) });
  await late.reboot.step();
  late.clock.t += REBOOT_DRAIN_MS - 1;
  expect(await late.reboot.step()).toBe("wait");
  late.clock.t += 1;
  expect(await late.reboot.step()).toBe("reboot");
});

test("a drain left behind (the window closed, the flag gone, or the updater restarted) restarts the kernel instead of rebooting", async () => {
  const closed = world({ busy: 0, since: Date.UTC(2026, 11, 9, 3, 0), mark: Date.UTC(2026, 11, 10, 4, 58) });
  closed.clock.t = Date.UTC(2026, 11, 10, 5, 1);
  expect(await closed.reboot.step()).toBe("abandon");
  expect(closed.calls).toEqual(["resume"]);
  expect(closed.w.mark).toBeNull();
  const gone = world({ since: null, mark: Date.UTC(2026, 11, 10, 3, 29) });
  expect(await gone.reboot.step()).toBe("abandon");
  expect(gone.calls).toEqual(["resume"]);
});

test("a drain marker written under a previous boot is the reboot that happened, not an abandoned drain", async () => {
  const x = world({ since: null, mark: Date.UTC(2026, 11, 10, 3, 29), markBoot: "boot-before" });
  expect(await x.reboot.step()).toBe("none");
  expect(x.calls).toEqual([]);
  expect(x.w.mark).toBeNull();
  // The same marker on this boot is an abandoned drain: the kernel is given its work back.
  const same = world({ since: null, mark: Date.UTC(2026, 11, 10, 3, 29) });
  expect(await same.reboot.step()).toBe("abandon");
  expect(same.calls).toEqual(["resume"]);
  expect(same.w.mark).toBeNull();
});

test("a reboot that fails is not told, restarts the package timers, and gives a drained kernel its work back", async () => {
  const x = world({ rebootFails: true });
  expect(await x.reboot.step()).toBe("wait");
  expect(x.calls).toEqual(["stop-package-timers", "reboot", "start-package-timers"]);
  expect(await x.store.alerts()).toEqual([]);
  const drained = world({ rebootFails: true, busy: 0, since: Date.UTC(2026, 11, 9, 3, 0), mark: Date.UTC(2026, 11, 10, 3, 29) });
  await drained.reboot.step();
  expect(drained.calls).toEqual(["stop-package-timers", "reboot", "resume", "start-package-timers"]);
  expect(drained.w.mark).toBeNull();
});
