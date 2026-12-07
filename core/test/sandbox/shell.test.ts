import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellOut } from "../../src/sandbox/index.ts";
import { codeHostFor, localCodeHost } from "../../src/sandbox/index.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";

// The agent shell end to end: the kernel (real Postgres and reconciler), the real launcher as its own process and real Docker
// (runc) on a small image. A run's box gets the agent's memory and the task's files read-only, runs commands with the timeout
// the model set, and stops when the run ends.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const root = join(core, "..");
const RUN = `s${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-runner-fake:${RUN}`;
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqs${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address() as AddressInfo;
      s.close(() => resolve(a.port));
    });
  });
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const state = mkdtempSync(join(tmpdir(), "ahq-sh-"));
const data = mkdtempSync(join(tmpdir(), "ahq-sh-data-"));
let kernelPort = 0, controlPort = 0, boxPort = 0, hostIp = "", proc: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  [kernelPort, controlPort, boxPort] = [await freePort(), await freePort(), await freePort()];
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  sh("docker", ["build", "-q", "-f", join(core, "test/sandbox/fake/runner.Dockerfile"), "-t", IMAGE, root]);
  if (!linux) hostIp = sh("docker", ["run", "--rm", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "";
  proc = Bun.spawn(["bun", "launcher/main.ts"], {
    cwd: core,
    env: {
      ...process.env, LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: `http://127.0.0.1:${kernelPort}`, LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`,
      LAUNCHER_NETWORK: NETWORK, LAUNCHER_NET_BRIDGE: NET.bridge, LAUNCHER_NET_SUBNET: NET.subnet, LAUNCHER_NET_GATEWAY: NET.gateway, SANDBOX_RUNTIME: "runc",
      ...(linux ? {} : { LAUNCHER_BOX_LISTEN: `0.0.0.0:${boxPort}`, LAUNCHER_BOX_URL: `http://${hostIp}:${boxPort}` }),
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}, 300_000);

afterAll(() => {
  proc?.kill();
  for (const n of sh("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", "-v", n]);
  sh("docker", ["rmi", "-f", IMAGE]);
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("a run's shell reads its files, keeps its scratch, honours the timeout and stops with the run", async () => {
  const x = await world({
    http: { port: kernelPort },
    sandbox: {
      launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => KEY, boxUrl: linux ? `http://${NET.gateway}:8200` : `http://${hostIp}:${boxPort}` },
      codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }),
      dataDir: mkdtempSync(join(data, "kernel-")),
      scope: { listed: () => false, agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => IMAGE,
      computersMax: () => 1,
      backstopMs: 300,
    },
  });
  try {
    const agent = await x.agent("steward");
    await x.q("insert into core.memory (workspace_id, agent_id, fact, src) values ($1, $2, 'the deploy runs at 09:00', 'owner')", [x.ws, agent]);
    const out: ShellOut[] = [];
    let boxed = "";
    x.bodies.set(agent, async (a) => {
      const shell = x.core.sandbox?.shell;
      if (!shell) throw new Error("no shell wired");
      await x.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, '../report q3.csv', 'text/csv', $3, $4)", [x.ws, a.task, Buffer.from("a,b\n1,2\n"), createHash("sha256").update("a,b\n1,2\n").digest("hex")]);
      shell.boot(a);
      out.push(await shell.exec(a, "cat /aidenhq-in/memory.md; ls /aidenhq-in/task; echo kept > /workspace/x", 30));
      out.push(await shell.exec(a, "cat /workspace/x; touch /aidenhq-in/no 2>&1; echo err >&2", 30));
      out.push(await shell.exec(a, "echo start; sleep 30; echo never", 2));
      boxed = String((await x.q("select id from core.sandboxes where task_id = $1 and kind = 'shell'", [a.task]))[0]?.id);
      await shell.end(a);
      return {};
    });
    await x.task(agent);
    await until("the run's three commands", async () => out.length === 3 || undefined, 120_000);
    expect(out[0]?.exitCode).toBe(0);
    expect(out[0]?.output).toContain("the deploy runs at 09:00");
    // A file's name is one safe path segment.
    expect(out[0]?.output).toContain(".._report_q3.csv".replace(/^\.+/, "_"));
    expect(out[1]?.output).toContain("kept");
    expect(out[1]?.output).toMatch(/Read-only file system/);
    expect(out[1]?.output).toContain("err");
    expect(out[2]?.timedOut).toBe(true);
    expect(out[2]?.output).toContain("start");
    expect(out[2]?.output).not.toContain("never");
    await until("the shell stopped", async () => ((await x.q("select state from core.sandboxes where id = $1", [boxed]))[0]?.state === "exited" ? true : undefined), 60_000);
  } finally {
    await x.close();
  }
}, 300_000);
