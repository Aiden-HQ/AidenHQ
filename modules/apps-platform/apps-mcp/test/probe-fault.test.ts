import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { healthTick } from "../src/loops.js";
import { createPlatform } from "../src/platform.js";
import { NoPod } from "../src/kube-runtime.js";

const quiet = { warn: () => {}, info: () => {} };

// The real platform on a fake docker: `run` (the health probe helper) and `compose ps` are the calls these tests steer.
function setup(exec: (args: string[]) => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), "probe-fault-"));
  const registryPath = join(dir, "apps.modules.yaml");
  writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://web:8080/health, grace_sec: 0 } }\n");
  const p = createPlatform(
    { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, exec },
    quiet,
  );
  // What runs: a healthy deploy of the one app, long enough ago that the tick probes it.
  p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
  return p;
}

const dockerDown = async (): Promise<string> => {
  throw Object.assign(new Error("docker run --rm --pull never failed: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"), { stdout: "", killed: false });
};
// The probe's answer now goes in a file (one-shot.ts), so a healthy run writes PROBE's `null` there and prints nothing.
const healthyProbe = (args: string[]): Promise<string> => {
  const env = args[args.indexOf("-e") + 1]!;
  writeFileSync(env.slice(env.indexOf("=") + 1), "null");
  return Promise.resolve("");
};

describe("a probe that couldn't run", () => {
  it("opens no incident, reads unknown, not unhealthy, and a later probe returns it to healthy", async () => {
    let down = true;
    const p = setup((args) => (args[0] === "run" ? (down ? dockerDown() : healthyProbe(args)) : args[0] === "wait" ? Promise.resolve("0") : Promise.reject(new Error("no docker"))));
    await healthTick(p, quiet);
    // The platform fault: no per-app incident, and the app is unknown (the containers' own reading would fail too).
    expect(p.store.openIncident("notes")).toBeUndefined();
    const row = await p.status(p.find("notes"));
    expect(row).toMatchObject({ state: "unknown", healthy: false });
    expect(row.state_reason).toMatch(/^probe could not run: .*docker/i);
    expect(p.qualityFor(p.find("notes"))).toMatchObject({ state: "unknown" });

    down = false;
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toBeUndefined();
    expect(await p.status(p.find("notes"))).toMatchObject({ state: "healthy", healthy: true });
  });

  it("leaves an existing incident as it is and starts no rollback streak", async () => {
    let down = false;
    const p = setup((args) => (args[0] === "run" ? (down ? dockerDown() : healthyProbe(args)) : args[0] === "wait" ? Promise.resolve("0") : Promise.reject(new Error("no docker"))));
    await healthTick(p, quiet);
    // An auto-deployed app whose earlier, app-side failures the watch is counting; the fault must not extend that streak.
    p.store.addDeploy({ app: "notes", sha: "b".repeat(40), images_json: "[]", by: "auto-deploy", at: Date.now() - 60_000, status: "healthy", detail: "" });
    let calls = 0;
    const rewriting = Object.assign(Object.create(p), { noAutoRollback: async () => (calls++, false) });
    p.store.addIncident("notes", "unhealthy", "an earlier outage of its own");
    down = true;
    await healthTick(rewriting, quiet);
    expect(calls).toBe(0); // no streak from a platform fault, so the watch never ran
    expect(p.store.openIncident("notes")?.detail).toBe("an earlier outage of its own");
  });
});

describe("the daemon check doesn't depend on how the failure reads", () => {
  it("counts a Docker failure whose text names no socket, when the daemon doesn't answer, as a platform fault", async () => {
    // A DOCKER_HOST TCP daemon refusing connections: the CLI says `dial tcp ... connect: connection refused`, not a socket.
    const refused = () => Promise.reject(Object.assign(new Error("docker run --rm --pull never failed: dial tcp 127.0.0.1:2375: connect: connection refused"), { stdout: "", killed: false }));
    const p = setup((args) => (args[0] === "version" ? Promise.reject(new Error("daemon down")) : refused()));
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toBeUndefined();
    expect(await p.status(p.find("notes"))).toMatchObject({ state: "unknown", state_reason: expect.stringMatching(/^probe could not run: .*connection refused/) });
  });

  it("keeps an app-side class when the probe printed one, even if the daemon is down by the time it is asked", async () => {
    const p = setup(async (args) => {
      if (args[0] === "run") throw Object.assign(new Error("docker run failed"), { stdout: "PROBE connection-refused\n", code: 1, killed: false });
      throw new Error("daemon down");
    });
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toMatchObject({ kind: "unhealthy", detail: expect.stringMatching(/^health probe failed: connection-refused/) });
  });
});

it("a failed `wait` with the helper still present is a platform fault, even when the daemon answers `version`", async () => {
  // The runner sees `wait` lose its connection and `inspect` still find the container: the helper may be running, so this is
  // not the app's outage. The daemon answering `version` afterwards must not turn it into one: the runner already decided.
  const p = setup(async (args) => {
    if (args[0] === "run") return healthyProbe(args);
    if (args[0] === "wait") throw new Error("docker wait failed: socket hang up");
    if (args[0] === "inspect") return "{}";
    return "29.10.1"; // `version --format`: the daemon is up
  });
  await healthTick(p, quiet);
  expect(p.store.openIncident("notes")).toBeUndefined();
  const row = await p.status(p.find("notes"));
  expect(row).toMatchObject({ state: "unknown", healthy: false });
  expect(row.state_reason).toMatch(/^probe could not run: docker wait failed: .*socket hang up/);
});

describe("app-side failures still raise their incidents", () => {
  it("an HTTP error from the app raises unhealthy", async () => {
    const p = setup(async (args) => {
      if (args[0] === "run") throw Object.assign(new Error("docker run failed"), { stdout: "HTTP 500\n", code: 2, killed: false });
      throw new Error("no docker");
    });
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toMatchObject({ kind: "unhealthy", detail: "health answered HTTP 500" });
    expect(await p.status(p.find("notes"))).toMatchObject({ state: "unhealthy" });
  });

  it("an exited container raises exited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-exited-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { grace_sec: 0 } }\n");
    const p = createPlatform(
      {
        registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir },
        exec: async (args) => {
          if (args.includes("ps") && !args.includes("-q")) return '{"Service":"web","State":"exited","ExitCode":1}\n';
          if (args.includes("ps")) return "";
          throw new Error("no docker");
        },
      },
      quiet,
    );
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toMatchObject({ kind: "exited", detail: "container web exited code 1" });
  });
});

// Finding bdc8fdb: a hosted app whose pod exited or CrashLoopBackOff'd has no running pod (`kube.address()` throws NoPod).
// That is the app's own outage, never a platform fault, so it raises `exited` and reads unhealthy, not unknown.
it("a hosted app with no running pod reads as an app outage, not a platform fault", async () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-nopod-"));
  const registryPath = join(dir, "apps.modules.yaml");
  writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://web:8080/health, grace_sec: 0 } }\n");
  // A minimal hosted runtime: address() throws the app's missing pod (NoPod); containers() has no running containers.
  const kube = {
    address: async () => { throw new NoPod("notes has no running pod at 12345678"); },
    containers: async () => [{ Service: "web", State: "exited", ExitCode: 1 }],
  };
  const p = createPlatform(
    { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, kube, exec: async () => { throw new Error("no docker"); } } as never,
    quiet,
  );
  p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
  await healthTick(p, quiet);
  expect(p.store.openIncident("notes")).toMatchObject({ kind: "exited", detail: "container web exited code 1" });
  expect(await p.status(p.find("notes"))).toMatchObject({ state: "unhealthy", healthy: false });
});

// Finding 189b138: hosted, the probe never follows a redirect, and `HTTP 302` is the app's own answer. It is an app-side
// response (unhealthy), not a platform fault (unknown). The real hosted probe runs here: node -e PROBE <url> manual.
it("a hosted probe's redirect is the app's response, not a platform fault", async () => {
  const server = createServer((_req, res) => { res.writeHead(302, { location: "/login" }); res.end(); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "probe-302-"));
  try {
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, `apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://127.0.0.1:${port}/health, grace_sec: 0 } }\n`);
    // Hosted: address() returns the pod's IP, which here is loopback so the real probe reaches the local server.
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, kube: { address: async () => "127.0.0.1" }, exec: async () => { throw new Error("no docker"); } } as never,
      quiet,
    );
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
    await healthTick(p, quiet);
    expect(p.store.openIncident("notes")).toMatchObject({ kind: "unhealthy", detail: "health answered HTTP 302" });
    expect(await p.status(p.find("notes"))).toMatchObject({ state: "unhealthy" });
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});


// The identity scan runs the same Docker CLI (ps, inspect, top, the one-shot). A failure one of those calls raised is the
// tooling's: the platform couldn't run the probe, so it is a non-hard warning (no failed deploy, no app incident). A check
// this code raised about the app's own containers (no id, no running container) stays a hard finding.
describe("the identity scan through the Docker client", () => {
  const scan = (exec: (args: string[]) => Promise<string>) => {
    const dir = mkdtempSync(join(tmpdir(), "probe-identity-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://web:8080/health, grace_sec: 0 } }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, exec },
      quiet,
    );
    const plat = join(dir, ".platform", "notes");
    mkdirSync(plat, { recursive: true });
    writeFileSync(join(plat, "compose.sandboxed.json"), JSON.stringify({ services: { web: { image: "x", ports: [{ published: 8080, target: 8080 }] } } }));
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
    p.store.setRunning("notes", "a".repeat(40));
    return p.engine.identity!(p.find("notes"));
  };

  it("a Docker call that fails is a non-hard platform fault, never a failed deploy", async () => {
    const r = (await scan(async () => { throw Object.assign(new Error("docker ps failed: Cannot connect to the Docker daemon"), { stdout: "", code: 1, killed: false }); }))!;
    expect(r.ok).toBe(false); // never a pass: no gate ran. Not hard either, and marked as a fault so `failed()` skips it.
    expect(r.findings).toEqual([{ hard: false, verdict: "fault", what: expect.stringContaining("not checked: the identity probe couldn't run") }]);
  });

  // Staging the request file is the platform's own step (writeFileSync in a full or read-only filesystem). A failure
  // there never reached the one-shot's Docker call, so it must read as a platform fault, not a hard `unconfirmed` finding
  // that fails the deploy and pages the owner.
  it("a request file that cannot be staged is a platform fault, not a failed deploy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-stage-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://web:8080/health, grace_sec: 0 } }\n");
    const id = "a".repeat(64);
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, exec: async (args) => {
        if (args[0] === "ps") return id;
        if (args[0] === "inspect") return JSON.stringify([{ Id: id, State: { Running: true }, Config: { Labels: { "com.docker.compose.service": "web" }, ExposedPorts: { "8080/tcp": {} } }, NetworkSettings: { Networks: {} } }]);
        if (args[0] === "top") return "UID PID\n0 1\n";
        return "";
      } },
      quiet,
    );
    const plat = join(dir, ".platform", "notes");
    mkdirSync(plat, { recursive: true });
    writeFileSync(join(plat, "compose.sandboxed.json"), JSON.stringify({ services: { web: { image: "x", ports: [{ published: 8080, target: 8080 }] } } }));
    // `.platform/.one-shot` exists as a file, so the request-file directory cannot be created: ENOTDIR/ENOSPC, no Docker.
    writeFileSync(join(dir, ".platform", ".one-shot"), "not a directory");
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 0, status: "healthy", detail: "" });
    p.store.setRunning("notes", "a".repeat(40));
    const r = (await p.engine.identity!(p.find("notes")))!;
    expect(r.ok).toBe(false);
    expect(r.fault).toBeTruthy();
    expect(r.findings).toEqual([{ hard: false, verdict: "fault", what: expect.stringContaining("staging its request failed") }]);
  });

  it("a container with no id is the app's own hard finding, not tooling's", async () => {
    // `ps` answers one container; `inspect` returns no id: identityCheck's own check says so, and that is hard.
    const r = (await scan(async (args) => (args[0] === "ps" ? "deadbeef" : JSON.stringify([{ State: { Running: true }, Config: { Labels: {} } }]))))!;
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ hard: true, verdict: "unconfirmed" });
  });
});
