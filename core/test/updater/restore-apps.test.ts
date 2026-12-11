import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHost, Paths, type DockerHostOpts, type Exec } from "../../src/updater/index.ts";

const host = (exec: Exec, data = Paths.data) => {
  const o: DockerHostOpts = {
    paths: { ...Paths, data },
    compose: ["docker", "compose", "-p", "test", "-f", "test.yaml"],
    exec,
    apparmorDir: null,
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),
    packages: async () => undefined,
    selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0,
  };
  return dockerHost(o);
};

test("a restore stops every launcher box and starts only the app boxes again, in their start order, as the same containers", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-restore-apps-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    // Docker lists the newest first; `aidenhq.order` (main first) is the launcher's own start order, an older box has none.
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app2|1|app-pad\napp3||app-pad-2\napp1|0|app-dash\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\napp2\napp3\nsession1\njob1\nrunner1\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = host(exec, data);

    const apps = await h.stopServices();
    expect(apps).toEqual(["app1", "app2", "app3"]);
    // Postgres stays up; every other service stops.
    // The kernel first and alone (it drains while the launcher still runs), then the rest.
    const compose = ["docker", "compose", "-p", "test", "-f", "test.yaml"];
    expect(calls.filter((c) => c[3] === "-p" || c[1] === "compose").filter((c) => c.includes("stop"))).toEqual([[...compose, "stop", "kernel"], [...compose, "stop", "launcher"]]);
    // Every launcher box stops, sessions, jobs and runners included.
    expect(calls).toContainEqual(["docker", "stop", "app1", "app2", "app3", "session1", "job1", "runner1"]);

    // Only the apps come back, as the same containers: a redeploy would give an app a new id.
    expect(await h.startApps(apps)).toEqual([]);
    expect(calls.filter((c) => c[1] === "start")).toEqual([["docker", "start", "app1"], ["docker", "start", "app2"], ["docker", "start", "app3"]]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the app boxes are saved before they stop, so a stop that throws loses none of them", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-restore-apps-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\napp2\n", err: "" };
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app2|1|app-pad\napp1|0|app-dash\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\napp2\nsession1\n", err: "" };
    // Docker stopped app1 and then failed on app2: app1 is down with no listing that still names it.
    if (argv[1] === "stop") return { code: 1, out: "", err: "Error response from daemon: cannot stop app2" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = host(exec, data);
    await expect(h.stopServices()).rejects.toThrow("stopping the launcher's computers and apps");
    // Both boxes are saved, so the next restore starts the one this failed stop already took down.
    expect(h.pendingApps()).toEqual(["app1", "app2"]);
    const saved = calls.findIndex((c) => c[1] === "ps" && c.includes("-aq"));
    const stopped = calls.findIndex((c) => c[1] === "stop");
    expect(saved).toBeGreaterThan(-1);
    expect(stopped).toBeGreaterThan(saved);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("an app box that does not start is reported with docker's reason", async () => {
  const exec: Exec = async (argv) => (argv[1] === "start" && argv[2] === "app2" ? { code: 1, out: "", err: "No such container: app2" } : { code: 0, out: "", err: "" });
  expect(await host(exec).startApps(["app1", "app2"])).toEqual(["app2 (No such container: app2)"]);
});

test("a failed database restore starts no app writers, and its saved boxes start once a retry succeeds", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-restore-apps-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\n", err: "" };
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app1|0|app-dash\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = host(exec, data);
    // The restore stops app1 and saves it before the database is touched.
    const appIds = await h.rememberApps(await h.stopServices());
    expect(appIds).toEqual(["app1"]);
    expect(h.pendingApps()).toEqual(["app1"]);

    // pg_restore failed half way: the box must not be started against the partial database, and it stays saved.
    expect(await h.restoreApps(appIds, false)).toEqual([]);
    expect(calls.filter((c) => c[1] === "start")).toEqual([]);
    expect(h.pendingApps()).toEqual(["app1"]);

    // The retry stops nothing (app1 is already down), but starts the saved box once the database is whole, then forgets it.
    expect(await h.restoreApps([], true)).toEqual([]);
    expect(calls.filter((c) => c[1] === "start")).toEqual([["docker", "start", "app1"]]);
    expect(h.pendingApps()).toEqual([]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("an update's quiesce stops the services and only the app boxes; checks, builds and sessions keep running; the apps come back after", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-quiesce-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\napp2\n", err: "" };
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app1|0|app-dash\napp2|1|app-pad\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\napp2\ncheck1\nbuild1\nsession1\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = host(exec, data);
    await h.quiesce();
    expect(calls.filter((c) => c[1] === "stop")).toEqual([["docker", "stop", "app1", "app2"]]);
    expect(await h.resumeApps()).toEqual([]);
    expect(calls.filter((c) => c[1] === "start")).toEqual([["docker", "start", "app1"], ["docker", "start", "app2"]]);
    // Before a rollback's restore every launcher box stops.
    calls.length = 0;
    await h.quiesce({ all: true });
    expect(calls.filter((c) => c[1] === "stop")).toEqual([["docker", "stop", "app1", "app2", "check1", "build1", "session1"]]);
    await h.resumeApps();
    // Nothing is left recorded: a later run has nothing to start.
    calls.length = 0;
    expect(await h.resumeApps()).toEqual([]);
    expect(calls.filter((c) => c[1] === "start")).toEqual([]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("an update's quiesce records the app names it stops before the stop, and a successful resume holds them through their startup grace", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-held-apps-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\napp2\n", err: "" };
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app2|1|app-roadmap-keeper\napp1|0|app-velocity\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\napp2\ncheck1\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const marker = join(data, "kernel", "held-apps.json");
  try {
    const h = host(exec, data);
    await h.quiesce();
    const held = JSON.parse(readFileSync(marker, "utf8")) as { at: number; apps: string[] };
    expect(held.apps.sort()).toEqual(["roadmap-keeper", "velocity"]);
    expect(Number.isFinite(held.at)).toBe(true);
    // The marker is written before the boxes stop: the new kernel's first tick has it.
    const written = calls.findIndex((c) => c[1] === "ps" && c.includes("label=aidenhq.kind=app"));
    const stopped = calls.findIndex((c) => c[1] === "stop");
    expect(written).toBeGreaterThan(-1);
    expect(stopped).toBeGreaterThan(written);
    // Every held app started: the pending record goes, but the marker keeps them held through their startup grace.
    expect(await h.resumeApps()).toEqual([]);
    expect(h.pendingApps()).toEqual([]);
    const resolved = JSON.parse(readFileSync(marker, "utf8")) as { apps: string[]; started?: { at: number; apps: string[] } };
    expect(resolved.apps).toEqual([]);
    expect(resolved.started?.apps.sort()).toEqual(["roadmap-keeper", "velocity"]);
    expect(Number.isFinite(resolved.started?.at)).toBe(true);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("an app that does not start stays held, while one that did is held only through its startup grace, even when the failed box cannot be inspected", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-held-apps-"));
  const exec: Exec = async (argv) => {
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\n", err: "" };
    if (argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\napp2\n", err: "" };
    if (argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "app2|1|app-roadmap-keeper\napp1|0|app-velocity\n", err: "" };
    if (argv[1] === "ps") return { code: 0, out: "app1\napp2\n", err: "" };
    // The failed box was removed by a redeploy: inspecting it now answers nothing. The names were read before the starts.
    if (argv[1] === "inspect") return { code: 1, out: "", err: "Error: No such object: app2" };
    if (argv[1] === "start" && argv[2] === "app2") return { code: 1, out: "", err: "No such container: app2" };
    return { code: 0, out: "", err: "" };
  };
  const marker = join(data, "kernel", "held-apps.json");
  try {
    const h = host(exec, data);
    await h.quiesce();
    expect(await h.resumeApps()).toEqual(["app2 (No such container: app2)"]);
    // The box that did start is held only through its grace; the one that did not stays held until the marker ages out.
    const held = JSON.parse(readFileSync(marker, "utf8")) as { apps: string[]; started?: { at: number; apps: string[] } };
    expect(held.apps).toEqual(["roadmap-keeper"]);
    expect(held.started?.apps).toEqual(["velocity"]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a stop loads the AppArmor profile into the running kernel before any service stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aidenhq-apparmor-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[0] === "apparmor_parser" && argv[1] === "--version") return { code: 0, out: "AppArmor parser version 4.0.1\n", err: "" };
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\ncaddy\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = dockerHost({ packages: async () => undefined, paths: { ...Paths, data: dir }, compose: ["docker", "compose", "-p", "test", "-f", "test.yaml"], exec, apparmorDir: dir, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
    await h.quiesce();
    const load = calls.findIndex((c) => c[0] === "apparmor_parser" && c[1] === "-r");
    const stopKernel = calls.findIndex((c) => c.includes("stop") && c.includes("kernel"));
    expect(load).toBeGreaterThan(-1);
    expect(stopKernel).toBeGreaterThan(load);
    // The profile on disk lets runc signal the container: without it `docker stop` is denied and the kernel is killed 20 s later.
    expect(readFileSync(join(dir, "aidenhq-kernel"), "utf8")).toContain("signal (receive) peer=runc,");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a package step that restarts Docker brings back the app boxes live-restore did not keep", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-host-packages-"));
  const calls: string[][] = [];
  let restarted = false;
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[0] === "docker" && argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: restarted ? "" : "app1|1|app-one\napp2|0|app-two\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = dockerHost({
      packages: async () => {
        restarted = true;
      },
      paths: { ...Paths, data },
      compose: ["docker", "compose", "-p", "test", "-f", "test.yaml"],
      exec,
      apparmorDir: null,
      state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
      verifyRoute: async () => ({ ok: true }),
      selfReplace: async () => undefined,
      drain: async () => undefined,
      busy: async () => 0,
    });
    await h.packages();
    // In the launcher's start order, not Docker's newest-first listing.
    expect(calls.filter((c) => c[0] === "docker" && c[1] === "start").map((c) => c[2])).toEqual(["app2", "app1"]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a package step waits while sandbox work is live and converges on the idle pass", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-host-packages-"));
  let busy: number | undefined = 1;
  let packages = 0;
  const exec: Exec = async (argv) => {
    if (argv[0] === "docker" && argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: "", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = dockerHost({
      packages: async () => void packages++,
      paths: { ...Paths, data },
      compose: ["docker", "compose", "-p", "test", "-f", "test.yaml"],
      exec,
      apparmorDir: null,
      state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
      verifyRoute: async () => ({ ok: true }),
      selfReplace: async () => undefined,
      drain: async () => undefined,
      busy: async () => busy,
    });
    // A check or session is running: restarting Docker now would stop it, so the pins wait and are recorded.
    await h.packages();
    expect(packages).toBe(0);
    expect(h.packagesPending()).toBe(true);

    // The idle pass converges them once that work has ended.
    busy = 0;
    await h.packages();
    expect(packages).toBe(1);
    expect(h.packagesPending()).toBe(false);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a failed package step names the app boxes it could not restart and keeps them for a retry", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-host-packages-"));
  let down = false;
  const exec: Exec = async (argv) => {
    if (argv[0] === "docker" && argv[1] === "ps" && argv.includes("-aq")) return { code: 0, out: "app1\napp2\n", err: "" };
    if (argv[0] === "docker" && argv[1] === "ps" && argv.includes("label=aidenhq.kind=app")) return { code: 0, out: down ? "" : "app1|0|app-one\napp2|1|app-two\n", err: "" };
    if (argv[0] === "docker" && argv[1] === "start" && argv[2] === "app2") return { code: 1, out: "", err: "No such container: app2" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = dockerHost({
      packages: async () => {
        down = true;
        throw new Error("installing the pinned packages failed (exit 100)");
      },
      paths: { ...Paths, data },
      compose: ["docker", "compose", "-p", "test", "-f", "test.yaml"],
      exec,
      apparmorDir: null,
      state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
      verifyRoute: async () => ({ ok: true }),
      selfReplace: async () => undefined,
      drain: async () => undefined,
      busy: async () => 0,
    });
    // The package run's own failure stays, and the box it could not bring back is named with Docker's reason.
    await expect(h.packages()).rejects.toThrow(/installing the pinned packages failed .*app2 \(No such container: app2\)/);
    // The box stays recorded, so a later restore start brings it back.
    expect(h.pendingApps()).toEqual(["app2"]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("an update's quiesce leaves the front services running; a rollback's quiesce stops them", async () => {
  const data = mkdtempSync(join(tmpdir(), "aidenhq-quiesce-front-"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    if (argv[1] === "compose" && argv.includes("config")) return { code: 0, out: "postgres\nkernel\nlauncher\ncaddy\ncloudflared\nfront\nprimer\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  try {
    const h = host(exec, data);
    const stops = () => calls.filter((c) => c[1] === "compose" && c.includes("stop")).map((c) => c.slice(c.indexOf("stop") + 1));
    await h.quiesce();
    expect(stops()).toEqual([["kernel"], ["launcher", "primer"]]);
    calls.length = 0;
    await h.quiesce({ all: true });
    expect(stops()).toEqual([["kernel"], ["launcher", "caddy", "cloudflared", "front", "primer"]]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
