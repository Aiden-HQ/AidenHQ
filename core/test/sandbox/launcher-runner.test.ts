import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerSpec } from "../../launcher/protocol.ts";
import { CI_NET, runnerBusy, runnerCreateArgs, startRunner } from "../../launcher/runner.ts";
import { CI_NET_ENV } from "../../src/updater/index.ts";
import { until } from "../until.ts";

// A runner container as the launcher starts one, with real Docker: the real entrypoint (core/modules/ci/runner/start.sh) in an
// image whose config.sh and run.sh are stubs that record what they were given. It registers with legacy's arguments, the
// registration token reaches config.sh and nothing else (no env, no label, no mount, no file left behind), and the container
// is legacy's: runc, the CI network, no capability, no mount, no Docker socket.

const RUN = `r${Math.random().toString(36).slice(2, 8)}`;
const IMAGE = `aidenhq-runner-fake:${RUN}`;
const TOKEN = `AREGTOKEN${RUN}0123456789`;
const state = mkdtempSync(join(tmpdir(), "ahq-runner-"));
const sh = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let madeNet = false;
let id = "";
const name = () => `aidenhq-sbx-${id}-g1`;

beforeAll(() => {
  const ctx = mkdtempSync(join(tmpdir(), "ahq-runner-img-"));
  execFileSync("cp", [join(import.meta.dir, "../../modules/ci/runner/start.sh"), join(ctx, "start.sh")]);
  // config.sh records its arguments; run.sh its environment, then idles like a runner waiting for a job.
  writeFileSync(join(ctx, "config.sh"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > /home/runner/args\nprintf "%s" "$ACTIONS_RUNNER_INPUT_TOKEN" > /home/runner/token\n');
  writeFileSync(join(ctx, "run.sh"), "#!/usr/bin/env bash\nenv > /home/runner/env\nexec sleep infinity\n");
  writeFileSync(
    join(ctx, "Dockerfile"),
    [
      "FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530",
      "RUN useradd -m -u 1001 runner && install -d -o root -g root -m 0755 /opt/aidenhq && install -d -o runner -g runner -m 0700 /opt/aidenhq/start && install -o runner -g runner -m 0644 /dev/null /opt/aidenhq/allowed",
      "COPY --chown=root:root --chmod=0555 start.sh /opt/aidenhq/start.sh",
      "COPY --chown=runner:runner --chmod=0755 config.sh run.sh /home/runner/",
      "USER runner",
    ].join("\n"),
  );
  execFileSync("docker", ["build", "-q", "-t", IMAGE, ctx], { stdio: "ignore" });
  rmSync(ctx, { recursive: true, force: true });
  if (spawnSync("docker", ["network", "inspect", CI_NET.name]).status !== 0) {
    sh(["network", "create", "--driver", "bridge", "--subnet", CI_NET.subnet, "--gateway", CI_NET.gateway, "-o", `com.docker.network.bridge.name=${CI_NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", CI_NET.name]);
    madeNet = true;
  }
}, 600_000);

afterAll(() => {
  if (id) spawnSync("docker", ["rm", "-f", name()]);
  spawnSync("docker", ["rmi", "-f", IMAGE]);
  if (madeNet) spawnSync("docker", ["network", "rm", CI_NET.name]);
  rmSync(state, { recursive: true, force: true });
});

test("the updater makes the network the launcher checks", () => {
  expect({ name: CI_NET_ENV.NET, bridge: CI_NET_ENV.BRIDGE, subnet: CI_NET_ENV.SUBNET, gateway: CI_NET_ENV.GATEWAY }).toEqual({ ...CI_NET });
  // Nothing on the host is opened to the CI network.
  expect(CI_NET_ENV.GATEWAY_PORT).toBe("");
});

test("a runner registers with the right labels and group, and its token reaches nothing but config.sh", async () => {
  id = `ci-acme-${RUN}`;
  const spec = RunnerSpec.parse({ kind: "runner", org: "acme", group: "ex44", allowed: ["fleet/*", "acme/app"], token: TOKEN, config: "0123456789abcdef0123456789abcdef" });
  await startRunner({ state, id, gen: 1, spec, image: IMAGE, timeoutMs: 120_000, firewall: () => true });
  await until("the runner's run.sh", async () => spawnSync("docker", ["exec", name(), "test", "-f", "/home/runner/env"]).status === 0, 30_000);
  const args = sh(["exec", name(), "cat", "/home/runner/args"]).trim().split("\n");
  expect(args).toEqual(["--unattended", "--ephemeral", "--disableupdate", "--url", "https://github.com/acme", "--name", expect.stringMatching(/^aidenhq-/), "--labels", "aidenhq", "--work", "_work", "--runnergroup", "ex44"]);
  // The token reached config.sh in its environment, never an argv.
  expect(sh(["exec", name(), "cat", "/home/runner/token"])).toBe(TOKEN);
  expect(sh(["exec", name(), "cat", "/opt/aidenhq/allowed"])).toBe("fleet/*\nacme/app\n");
  // The start file is gone, run.sh's environment and the container's own record carry no token, nor does any file on the host.
  expect(spawnSync("docker", ["exec", name(), "test", "-e", "/opt/aidenhq/start/runner"]).status).not.toBe(0);
  expect(sh(["exec", name(), "cat", "/home/runner/env"])).not.toContain(TOKEN);
  expect(sh(["exec", name(), "sh", "-c", "cat /proc/1/environ | tr '\\0' '\\n'"])).not.toContain(TOKEN);
  const inspect = sh(["inspect", name()]);
  expect(inspect).not.toContain(TOKEN);
  expect(readdirSync(join(state, "env"))).toEqual([]);
  // Legacy's container: runc, the CI network, no capability, no new privileges, no mount, legacy's limits, removed on exit.
  const [c] = JSON.parse(inspect) as [{ HostConfig: Record<string, unknown>; Mounts: unknown[]; Config: { Labels: Record<string, string> } }];
  expect(c.HostConfig).toMatchObject({ Runtime: "runc", NetworkMode: CI_NET.name, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Privileged: false, Memory: 8 * 1024 ** 3, NanoCpus: 4e9, PidsLimit: 2048, Init: true, AutoRemove: true, Dns: ["1.1.1.1", "8.8.8.8"] });
  expect(c.HostConfig.Binds ?? null).toBeNull();
  expect(c.Mounts).toEqual([]);
  expect(c.Config.Labels["aidenhq.kind"]).toBe("runner");
  // Neither the Docker socket nor the install's vault is in reach.
  expect(spawnSync("docker", ["exec", name(), "sh", "-c", "test -e /var/run/docker.sock || test -e /run/docker.sock || test -e /var/lib/aidenhq"]).status).not.toBe(0);
  // Idle: Runner.Worker is not running.
  expect(await runnerBusy(name())).toBe(false);
}, 180_000);

test("no firewall rule, no start: the made container is removed", async () => {
  const spec = RunnerSpec.parse({ kind: "runner", org: "acme", allowed: ["fleet/*"], token: TOKEN, config: "0123456789abcdef0123456789abcdef" });
  const other = `ci-nofw-${RUN}`;
  await expect(startRunner({ state, id: other, gen: 1, spec, image: IMAGE, timeoutMs: 120_000, firewall: () => false })).rejects.toThrow("firewall");
  expect(spawnSync("docker", ["inspect", `aidenhq-sbx-${other}-g1`]).status).not.toBe(0);
}, 120_000);

test("the docker line names no host path, socket or secret", () => {
  const spec = RunnerSpec.parse({ kind: "runner", org: "acme", allowed: ["fleet/*"], token: TOKEN, config: "0123456789abcdef0123456789abcdef" });
  const argv = runnerCreateArgs("ci-acme-1", 1, spec, IMAGE);
  expect(argv).not.toContain("-v");
  expect(argv).not.toContain("--volume");
  expect(argv).not.toContain("--mount");
  expect(argv).not.toContain("--env-file");
  expect(argv.join(" ")).not.toContain(TOKEN);
  expect(argv.join(" ")).not.toContain("docker.sock");
  expect(existsSync(state)).toBe(true);
});
