import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceId } from "../../src/kinds/index.ts";
import { HostRefused } from "../../src/modhost/index.ts";
import { appImages, launcherBuilds, runOf, type AppImage, type AppSource } from "../../src/runtime/index.ts";
import { codeHostFor, gitCache, launcherApps, localCodeHost } from "../../src/sandbox/index.ts";
import { until } from "../until.ts";

// App images built from source end to end: a local repository, the kernel's git cache, the real launcher and the host
// daemon's BuildKit (real Docker), then the image deployed by its id on the launcher's app kind. Everything carries the run
// prefix and is removed at the end.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const RUN = `ab${Math.random().toString(36).slice(2, 7)}`;
const KEY = "launcher-key-0123456789-0123456789";
const BASE = "oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18";
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqb${RUN.slice(2, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };
const POOL = `10.${240 + Math.floor(Math.random() * 10)}.0.0/16`;
const WS = "00000000-0000-4000-8000-00000000a0b1" as WorkspaceId;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address() as AddressInfo;
      s.close(() => resolve(a.port));
    });
  });
const sh = (cmd: string, args: string[], o: { cwd?: string } = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: ["ignore", "pipe", "pipe"], ...(o.cwd ? { cwd: o.cwd } : {}) });
const git = (cwd: string, ...args: string[]) => sh("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd }).trim();

const state = mkdtempSync(join(tmpdir(), "ahq-ab-"));
const data = mkdtempSync(join(tmpdir(), "ahq-ab-data-"));
const work = join(data, "work"), bare = join(data, "local", "demo.git");
let controlPort = 0, proc: ReturnType<typeof Bun.spawn> | undefined;
let main = "";

// The app's own folder (`app/`): a server that answers health. `other/` is outside the app's folder; `probe/` proves what a
// build sees and may not do.
function write(file: string, text: string) {
  mkdirSync(join(work, file, ".."), { recursive: true });
  writeFileSync(join(work, file), text);
}
function makeRepo() {
  git(data, "init", "-q", "-b", "main", work);
  write("app/server.ts", `Bun.serve({ port: 8080, hostname: "0.0.0.0", fetch: () => new Response("ok") });\n`);
  // Only the app's folder, its `.dockerignore` honoured and its links kept as links (as legacy's checkout).
  write("app/Dockerfile", `FROM ${BASE}\nCOPY . /app\nRUN test ! -e /app/other && test -f /app/server.ts && test ! -e /app/notes.txt && test -L /app/main.ts\nUSER 1000\nCMD ["bun", "/app/server.ts"]\n`);
  write("app/.dockerignore", "notes.txt\n");
  write("app/notes.txt", "kept out of the image\n");
  symlinkSync("server.ts", join(work, "app/main.ts"));
  write("other/secret.txt", "not part of the app\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  main = git(work, "rev-parse", "HEAD");
  mkdirSync(join(data, "local"), { recursive: true });
  git(data, "clone", "-q", "--bare", work, bare);
}
// A commit on a branch that is not the app's, published as change 7's head (the local code host's pull request ref).
function changeHead(): string {
  git(work, "checkout", "-q", "-b", "feature");
  write("app/VERSION", "pr\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "pr");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "main");
  git(work, "push", "-q", bare, `${head}:refs/changes/7/head`);
  return head;
}

const builds = () => launcherBuilds({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
const images = () => appImages({ ws: WS, git: gitCache(mkdtempSync(join(data, "kernel-")), codeHostFor({ local: localCodeHost(join(data, "local")) })), builds: builds(), buildable: (r: string) => r.startsWith("local/") });
const app: AppSource = { name: `${RUN}-demo`, repo: "local/demo", path: "app", branch: "main" };
const built = async (a: AppSource, sha?: string): Promise<AppImage> => {
  const r = await images().image(a, sha, { waitMs: 10 * 60_000 });
  if ("building" in r) throw new Error("still building");
  return r;
};

beforeAll(async () => {
  controlPort = await freePort();
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  makeRepo();
  proc = Bun.spawn(["bun", "launcher/main.ts"], {
    cwd: core,
    env: {
      ...process.env, LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: "http://127.0.0.1:9", LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`,
      LAUNCHER_NETWORK: NETWORK, LAUNCHER_NET_BRIDGE: NET.bridge, LAUNCHER_NET_SUBNET: NET.subnet, LAUNCHER_NET_GATEWAY: NET.gateway, SANDBOX_RUNTIME: "runc", LAUNCHER_APP_POOL: POOL,
      ...(linux ? {} : { LAUNCHER_BOX_LISTEN: `127.0.0.1:${await freePort()}` }),
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}, 120_000);

afterAll(async () => {
  for (const n of sh("docker", ["ps", "-aq", "--filter", `name=aidenhq-sbx-app-${RUN}`]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", "-v", n]);
  for (const n of sh("docker", ["network", "ls", "-q", "--filter", `name=aidenhq-app-${RUN}`]).split("\n").filter(Boolean)) sh("docker", ["network", "rm", n]);
  for (const r of sh("docker", ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").filter((x) => x.startsWith(`aidenhq-app/${RUN}-`))) sh("docker", ["rmi", "-f", r]);
  proc?.kill();
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("an app builds from its repository at a commit and deploys by its image id", async () => {
  const first = await built(app);
  expect(first.sha).toBe(main);
  expect(first.image).toMatch(/^sha256:[0-9a-f]{64}$/);
  // The launcher's own tag and labels name it.
  const labels = JSON.parse(sh("docker", ["image", "inspect", "-f", "{{json .Config.Labels}}", first.image])) as Record<string, string>;
  expect(labels["aidenhq.keep"]).toBe("1");
  expect(labels["aidenhq.app-image"]).toBe(app.name);
  // Asked again (the same commit): the built image, no second build.
  const t = Date.now();
  expect(await built(app, main.slice(0, 10))).toEqual(first);
  expect(Date.now() - t).toBeLessThan(15_000);

  // A newer commit builds its own image; keeping only it removes the first (its tag and image).
  write("app/VERSION", "2\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "v2");
  git(work, "push", "-q", bare, "main");
  const second = await built(app);
  expect(second.image).not.toBe(first.image);
  await images().keep(app.name, [second.image]);
  expect(sh("docker", ["image", "ls", "--format", "{{.ID}}", "--no-trunc", `aidenhq-app/${app.name}`]).trim().split("\n")).toEqual([second.image]);

  const port = launcherApps({ url: `http://127.0.0.1:${controlPort}`, key: KEY });
  await port.start(app.name, 1, { image: second.image, port: 8080, health: "/", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: {} });
  // The launcher probes health from the host, which reaches app networks only on Linux (a Docker VM's are its own).
  const s = await until("the app up", async () => {
    const now = await port.status(app.name);
    return (linux ? now?.healthy : now?.state === "running") ? now : undefined;
  }, 120_000);
  expect(s?.gen).toBe(1);
  await port.stop(app.name, 1, { remove: true });
  // The purged app takes its built images.
  expect(sh("docker", ["image", "ls", "-q", `aidenhq-app/${app.name}`]).trim()).toBe("");
}, 900_000);

test("a deploy builds only a commit on the app's branch; a preview builds its pull request's head", async () => {
  const head = changeHead();
  const refused = await images().image(app, head).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(HostRefused);
  expect(String(refused)).toContain("is not on local/demo's main");
  // A head the PR no longer names is refused; its current head builds.
  const preview = { ...app, name: `${RUN}-demo-pr-7`, pr: 7 };
  expect(String(await images().image(preview, main).catch((e: unknown) => e))).toContain("moved to");
  const img = await built(preview, head);
  expect(img.sha).toBe(head);
  expect(sh("docker", ["image", "inspect", "-f", '{{index .Config.Labels "aidenhq.app-image"}}', img.image]).trim()).toBe(preview.name);
}, 900_000);

test("a build reaches no Docker socket, launcher state or entitlement, and a failure says why", async () => {
  git(work, "checkout", "-q", "main");
  write("probe/Dockerfile", [
    `FROM ${BASE}`,
    // Nothing of the host but the context: no Docker socket, no launcher state (its key), no launcher environment.
    `RUN test ! -e /var/run/docker.sock && test ! -e ${state} && ! env | grep -q LAUNCHER_ && echo isolated-ok`,
    // On the release topology the launcher's box listener is on the computers network's gateway, a host address the default
    // build network reaches as legacy's did: without a box's credential it answers nothing a build could use.
    ...(linux ? [`RUN bun -e 'const r = await fetch("http://${NET.gateway}:8200/api/v1/models", { signal: AbortSignal.timeout(5000) }).catch(() => undefined); console.log("box listener", r?.status ?? "unreachable"); if (r?.ok) process.exit(1)'`] : []),
    "",
  ].join("\n"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "probe");
  git(work, "push", "-q", bare, "main");
  const ok = await built({ ...app, name: `${RUN}-probe`, path: "probe" });
  expect(ok.image).toMatch(/^sha256:/);

  // Host networking and a required build secret are never granted.
  for (const [name, run, why] of [["hostnet", "RUN --network=host true", "network.host is not allowed"], ["secret", "RUN --mount=type=secret,id=vault,required=true cat /run/secrets/vault", "secret vault: not found"]] as const) {
    write(`${name}/Dockerfile`, `FROM ${BASE}\n${run}\n`);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", name);
    git(work, "push", "-q", bare, "main");
    const e = await images().image({ ...app, name: `${RUN}-${name}`, path: name }, undefined, { waitMs: 10 * 60_000 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HostRefused);
    expect(String(e)).toContain("didn't build");
    expect(String(e)).toContain(why);
  }
  // An image naming the launcher's own labels (it finds its boxes by them) never runs as an app; Docker Compose's are blanked
  // on the container, so it never passes for a release service.
  const port = launcherApps({ url: `http://127.0.0.1:${controlPort}`, key: KEY });
  const spec = (image: string) => ({ image, port: 8080, health: "/", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: {} });
  const labelled = (label: string, tag: string) => {
    execFileSync("docker", ["build", "-q", "-t", tag, "-"], { input: `FROM ${BASE}\nLABEL ${label}\n` });
    return sh("docker", ["image", "inspect", "-f", "{{.Id}}", tag]).trim();
  };
  const refusedStart = await port.start(`${RUN}-posing`, 1, spec(labelled("aidenhq.sandbox=other", `aidenhq-app/${RUN}-posing:t`))).catch((e: unknown) => e);
  expect(String(refusedStart)).toContain("carries the label aidenhq.sandbox");
  await port.start(`${RUN}-composed`, 1, spec(labelled("com.docker.compose.project=aidenhq", `aidenhq-app/${RUN}-composed:t`))).catch(() => undefined);
  const project = sh("docker", ["ps", "-a", "--filter", `name=${RUN}-composed`, "--format", '{{.Names}}|{{.Label "com.docker.compose.project"}}']).trim();
  expect(project).toBe(`aidenhq-sbx-app-${RUN}-composed-g1|`);

  // The Dockerfile buildx reads itself must be the commit's own file, never a link (to the launcher's key, say).
  mkdirSync(join(work, "linked"), { recursive: true });
  symlinkSync(join(state, "key"), join(work, "linked/Dockerfile"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "linked");
  git(work, "push", "-q", bare, "main");
  const linked = await images().image({ ...app, name: `${RUN}-linked`, path: "linked" }, undefined, { waitMs: 60_000 }).catch((e: unknown) => e);
  expect(String(linked)).toContain("Dockerfile is not a regular file");
  expect(String(linked)).not.toContain(KEY);

  // A third-party module's app never reads the install's own repositories.
  expect(String(await images().image({ ...app, thirdParty: true, untrusted: true }, undefined, { waitMs: 60_000 }).catch((e: unknown) => e))).toContain("only from a public repository");

  // No such folder at the commit.
  expect(String(await images().image({ ...app, path: "nowhere" }, undefined, { waitMs: 60_000 }).catch((e: unknown) => e))).toContain("has no folder nowhere");
}, 900_000);

test("an app's compose file builds its stage with its args and runs its one service as written, as `docker compose config` reads it", async () => {
  git(work, "checkout", "-q", "main");
  write("composed/server.ts", `Bun.serve({ port: 8080, hostname: "0.0.0.0", fetch: () => new Response("ok") });\n`);
  write("composed/docker/app.Dockerfile", `FROM ${BASE} AS base\nARG VERSION\nFROM base AS prod\nENV BUILT_VERSION=$VERSION\nLABEL stage=prod\nCOPY . /app\nFROM base AS other\nLABEL stage=other\n`);
  write("composed/app.env", `FROM_FILE=file\nONLY_FILE="quoted value"\n# a comment\nexport EXPORTED=1\nINTERP=\${NOPE:-from-file}\nLITERAL='\${NOPE:-kept}' # a note\nREF=\${INTERP}/api\n`);
  write("composed/compose.yaml", [
    "services:",
    "  web:",
    "    build:",
    "      context: .",
    "      dockerfile: docker/app.Dockerfile",
    "      target: prod",
    "      args:",
    '        VERSION: "${VERSION:-1.2}"',
    "    restart: unless-stopped",
    "    env_file: [app.env, { path: missing.env, required: false }]",
    "    environment:",
    '      PORT: "8080"',
    "      FROM_FILE: env-wins",
    '      DOLLAR: "a$$b"',
    "      UNSET: ${NOPE:-}",
    "      ALT: ${NOPE:+alt}",
    '      NESTED: "${NOPE:-${ALSO:-8080}}"',
    "      SKIPPED:",
    "      EXPORTED:",
    "      AIDENHQ_ANONYMOUS: tailnet",
    "      DATABASE_URL_FILE: /run/secrets/DATABASE_URL",
    '    ports: ["127.0.0.1:9999:8080"]',
    '    read_only: "${READ_ONLY:-true}"',
    "    tmpfs: [/tmp]",
    `    command: bun "/app/server.ts" --flag='a b'`,
    '    user: "1000:1000"',
    "    working_dir: /app",
    "",
  ].join("\n"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "composed");
  git(work, "push", "-q", bare, "main");
  const img = await built({ ...app, name: `${RUN}-web`, path: "composed" });

  // Legacy's own reading (`docker compose config --env-file /dev/null`, nothing in the environment) is the oracle; its JSON
  // keeps `$$` escaped and lists a value-less key as null (the container gets neither). The platform's AIDENHQ_* are its own.
  const oracle = JSON.parse(execFileSync("docker", ["compose", "-f", join(work, "composed/compose.yaml"), "--env-file", "/dev/null", "config", "--format", "json"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } })) as { services: { web: Record<string, unknown> } };
  const web = oracle.services.web as { environment: Record<string, string | null>; command: string[]; user: string; working_dir: string; read_only: boolean; tmpfs: string[]; ports: { target: number }[] };
  expect(img.run).toEqual({
    env: Object.fromEntries(Object.entries(web.environment).filter(([k, v]) => v !== null && !k.startsWith("AIDENHQ_")).map(([k, v]) => [k, String(v).replaceAll("$$", "$")])),
    command: web.command, user: web.user, working_dir: web.working_dir, read_only: web.read_only ? true : undefined, tmpfs: web.tmpfs, port: web.ports[0]?.target,
  });
  // The stage the file names, with its build arg.
  const config = JSON.parse(sh("docker", ["image", "inspect", "-f", "{{json .Config}}", img.image])) as { Env: string[]; Labels: Record<string, string> };
  expect(config.Labels.stage).toBe("prod");
  expect(config.Env).toContain("BUILT_VERSION=1.2");

  // The container runs as written: its command, user, directory, read-only root and tmpfs, with the file's environment.
  const port = launcherApps({ url: `http://127.0.0.1:${controlPort}`, key: KEY });
  const run = img.run;
  if (!run?.port) throw new Error("no compose settings");
  await port.start(`${RUN}-web`, 1, { image: img.image, port: run.port, health: "/", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, secrets: {}, ...runOf(run, {}) }).catch(() => undefined);
  const id = sh("docker", ["ps", "-aq", "--filter", `name=aidenhq-sbx-app-${RUN}-web`]).trim().split("\n")[0] ?? "";
  const c = JSON.parse(sh("docker", ["inspect", "-f", "{{json .}}", id])) as { Config: { Cmd: string[]; User: string; WorkingDir: string; Env: string[] }; HostConfig: { ReadonlyRootfs: boolean; Tmpfs: Record<string, string> } };
  expect(c.Config.Cmd).toEqual(["bun", "/app/server.ts", "--flag=a b"]);
  expect([c.Config.User, c.Config.WorkingDir, c.HostConfig.ReadonlyRootfs, Object.keys(c.HostConfig.Tmpfs)]).toEqual(["1000:1000", "/app", true, ["/tmp"]]);
  expect(c.Config.Env).toEqual(expect.arrayContaining(["FROM_FILE=env-wins", "ONLY_FILE=quoted value", "DOLLAR=a$b", "UNSET=", "DATABASE_URL_FILE=/run/secrets/DATABASE_URL", "INTERP=from-file", "NESTED=8080", "REF=from-file/api"]));
  await port.stop(`${RUN}-web`, 1, { remove: true });
}, 900_000);

test("a multi-service compose file runs every service: one build per folder, a pulled image pinned by digest, its start order and volumes, each naming the others", async () => {
  git(work, "checkout", "-q", "main");
  // Each service probes the ones its PROBE names, by name, and says which it reached.
  write("multi/server.ts", [
    `const net = require("node:net");`,
    `Bun.serve({ port: Number(process.env.PORT ?? 8080), hostname: "0.0.0.0", fetch: () => new Response("ok") });`,
    // A peer that may still be starting is tried again, for a while.
    `const probe = (t, n) => { const [h, p] = t.split(":"); const s = net.connect({ host: h, port: Number(p), timeout: 3000 }); s.on("connect", () => { console.log("reached " + t); s.destroy(); }); s.on("error", () => (n > 0 ? setTimeout(() => probe(t, n - 1), 500) : console.log("missed " + t))); };`,
    `for (const t of (process.env.PROBE ?? "").split(",").filter(Boolean)) probe(t, 40);`,
    "",
  ].join("\n"));
  write("multi/Dockerfile", `FROM ${BASE}\nCOPY . /app\nUSER 1000\nCMD ["bun", "/app/server.ts"]\n`);
  write("multi/compose.yaml", [
    "services:",
    "  web:",
    "    build: .",
    '    ports: ["8080:8080"]',
    '    environment: { PROBE: "cache:6379" }',
    "    depends_on: { cache: { condition: service_healthy } }",
    "  worker:",
    "    build: .",
    '    environment: { PORT: "9000", PROBE: "web:8080,cache:6379" }',
    "    depends_on: { web: { condition: service_started } }",
    "  cache:",
    "    image: oven/bun:1.4.5",
    `    command: ["bun", "-e", "require('node:net').createServer((s) => s.end()).listen(6379, '0.0.0.0')"]`,
    "    volumes: [cachedata:/cache, /scratch]",
    "    healthcheck:",
    `      test: ["CMD", "bun", "-e", "require('node:net').connect(6379, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"]`,
    "      interval: 1s",
    "  debug:",
    "    image: oven/bun:1.4.5",
    "    profiles: [debug]",
    "volumes:",
    "  cachedata:",
    "",
  ].join("\n"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "multi");
  git(work, "push", "-q", bare, "main");
  const name = `${RUN}-multi`;
  const img = await built({ ...app, name, path: "multi" });
  const run = img.run;
  if (!run?.services) throw new Error("no services");
  // web is the main service; the worker shares its build; the cache is pinned by its registry digest; debug's profile is never asked for.
  expect(run.service).toBe("web");
  expect(run.services.map((x) => [x.name, x.late ?? false])).toEqual([["cache", false], ["worker", true]]);
  expect(run.services[1]?.image).toBe(img.image);
  expect(run.services[0]?.image).toMatch(/^oven\/bun@sha256:[0-9a-f]{64}$/);
  expect(run.services[0]?.volumes).toEqual([{ name: "cachedata", target: "/cache" }, { target: "/scratch" }]);
  // web waits for the cache to be healthy by the cache's own healthcheck.
  expect([run.needs, run.services[0]?.health?.interval, run.services[0]?.health?.cmd?.startsWith("'bun' '-e'")]).toEqual([[{ service: "cache", condition: "healthy" }], "1s", true]);

  const port = launcherApps({ url: `http://127.0.0.1:${controlPort}`, key: KEY });
  await port.start(name, 1, { image: img.image, port: 8080, health: "/", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, secrets: {}, ...runOf(run, { AIDENHQ_APP: name }) });
  const reached = (service: string, want: string) => until(`${service} to reach ${want}`, async () => ((await port.logs(name, { service })).includes(`reached ${want}`) || undefined), 60_000);
  await reached("worker", "web:8080");
  await reached("worker", "cache:6379");
  await reached("web", "cache:6379");
  expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=app-${name}_cachedata`]).trim()).toBe(`app-${name}_cachedata`);
  await port.stop(name, 1, { remove: true });
  expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=app-${name}_`]).trim()).toBe("");
}, 900_000);

test("a compose file keeps legacy's refusals for every service", async () => {
  git(work, "checkout", "-q", "main");
  const svc = (n: string, more: string[] = []) => [`  ${n}:`, "    image: oven/bun:1.4.5", ...more];
  const cases: Record<string, [string[], string]> = {
    privileged: [["services:", ...svc("web", ["    privileged: true"])], "`privileged` is not supported"],
    host: [["services:", ...svc("web", ["    network_mode: host"])], "`network_mode` is not supported"],
    ports: [["services:", ...svc("web", ['    ports: ["8080:8080"]']), ...svc("api", ['    ports: ["9090:9090"]'])], "a second published port"],
    edge: [["services:", ...svc("edge-web", ['    ports: ["8080:8080"]'])], "edge-"],
    platform: [["services:", "  web:", "    image: aidenhq-app/other:1"], "the platform's or an app's own name"],
    bind: [["services:", ...svc("web", ["    volumes: [./data:/data]"])], "a host path"],
    socket: [["services:", ...svc("web", ["    volumes: [{ type: bind, source: /var/run/docker.sock, target: /s }]"])], "bind mount is not supported"],
    cycle: [["services:", ...svc("web", ['    ports: ["8080:8080"]', "    depends_on: [api]"]), ...svc("api", ["    depends_on: [web]"])], "depends_on goes round"],
    external: [["services:", ...svc("web", ["    volumes: [d:/d]"]), "volumes:", "  d: { external: true }"], "`external` is not supported"],
    many: [["services:", ...["a", "b", "c", "d", "e", "f"].flatMap((n) => svc(n, n === "a" ? ['    ports: ["8080:8080"]'] : []))], "at most 5"],
  };
  for (const [n, [lines]] of Object.entries(cases)) write(`bad/${n}.yaml`, [...lines, ""].join("\n"));
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "bad");
  git(work, "push", "-q", bare, "main");
  for (const [n, [, why]] of Object.entries(cases)) {
    const r = await images().image({ ...app, name: `${RUN}-bad`, path: "bad", compose: `${n}.yaml` }).then(() => "ran", (e: unknown) => (e instanceof HostRefused ? e.message : `other: ${String(e)}`));
    expect(`${n}: ${r}`).toContain(why);
  }
}, 300_000);
