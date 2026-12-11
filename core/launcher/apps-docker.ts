// Docker's side of the launcher's apps seam (runtime.ts `Apps`): an app's start, restore, status, address, exec, logs and
// removal on the server's own Docker. A hosted runtime brings its own `Apps`; `controlServer` uses whichever it has.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type Box, docker, EXTRA } from "./docker.ts";
import { type Apps, type LaunchInputs, Problem, type Runtime, RuntimeFailed } from "./runtime.ts";
import { beginPreparing } from "./preparing.ts";
import { listConfined, readConfinedJson } from "./confined.ts";
import { APP_ADDRESSES, claimAddresses, ensureAppNetwork, memberHosts, NoRoom, removeAppNetwork } from "./appnet.ts";
import { appNetwork, appVolume, composeVolume, type Ctx, launchInputs, Refused, runDir, secretsDir, serviceContainer, serviceInputs } from "./kinds.ts";
import { type AppRun, type AppSpec, type AppStatus, AppVolume } from "./protocol.ts";
import { LABELS } from "./appbuild.ts";

const HEALTH_MS = 2000;
// How long a start waits for a service others depend on to be healthy or finished (compose waited without a bound).
const WAIT_MS = 120_000;
// The labels an app image may carry of ours: the ones its build set.
const IMAGE_LABELS = new Set<string>(Object.values(LABELS));
const AppLabels = z.array(
  z.object({
    Name: z.string(),
    Config: z.object({ Labels: z.record(z.string(), z.string()).nullable() }),
    NetworkSettings: z.object({ Networks: z.record(z.string(), z.object({ IPAddress: z.string(), IPAMConfig: z.object({ IPv4Address: z.string().optional() }).nullable().optional() })).nullable() }),
  }),
);
// A volume as `docker volume inspect` names it: who made it (our label, or legacy compose's) and its driver.
const VolumeInfo = z.array(z.object({ Labels: z.record(z.string(), z.string()).nullable(), Driver: z.string(), Options: z.record(z.string(), z.string()).nullable() }));
const COMPOSE_PROJECT = "com.docker.compose.project", COMPOSE_VOLUME = "com.docker.compose.volume";

// The generation a start replaced, kept stopped for its restore: which of its containers ran, with their restart policies.
const Retained = z.object({ gen: z.number().int().positive(), back: z.array(z.object({ name: z.string(), restart: z.string() })) });
const retainedFile = (state: string, id: string) => join(runDir(state, id), "app", "retained.json");
function writeRetained(state: string, id: string, r: z.infer<typeof Retained> | null) {
  if (!r) return rmSync(retainedFile(state, id), { force: true });
  mkdirSync(dirname(retainedFile(state, id)), { recursive: true });
  writeFileSync(retainedFile(state, id), JSON.stringify(r));
}

/** A generation kept for a restore is no longer restorable once a removal takes it (`gen` and everything older). */
export function forgetKept(state: string, id: string, gen: number) {
  const kept = Retained.safeParse(readConfinedJson(dirname(retainedFile(state, id)), "retained.json", 64 * 1024));
  if (kept.success && kept.data.gen <= gen) writeRetained(state, id, null);
}

export const noAddress = (e: unknown) => new Problem(503, "busy", e instanceof Error ? e.message : String(e));

// Each container's address on `network`: the one it holds now, or (`fixed`) the one it was given to keep (a stopped one too).
export async function addressesOf(list: Box[], network: string, fixed = false): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!list.length) return out;
  const r = await docker(["inspect", ...list.map((b) => b.name)]);
  if (r.exitCode !== 0 && !r.stdout.trim().startsWith("[")) return out;
  for (const x of AppLabels.parse(JSON.parse(r.stdout || "[]"))) {
    const n = x.NetworkSettings.Networks?.[network];
    const ip = fixed ? n?.IPAMConfig?.IPv4Address : n?.IPAddress;
    if (ip) out.set(x.Name.replace(/^\//, ""), ip);
  }
  return out;
}

// An app's services are named apart from each other, from its main service and from the network's members (and
// localhost): every one is a host name every container of the app resolves.
export function checkServices(cfg: Config, spec: AppSpec) {
  const taken = new Set(["localhost", ...cfg.apps.members.map((m) => m.role)]);
  for (const n of [spec.service, ...(spec.services ?? []).map((x) => x.name)]) {
    if (n === undefined) continue;
    if (taken.has(n.toLowerCase())) throw new Problem(400, "refused", `service ${n}: the name is ${n.toLowerCase() === "localhost" ? "the container's own" : "a platform member's"} on the app's network`);
    taken.add(n.toLowerCase());
  }
  if (spec.services?.length && !spec.service) throw new Problem(400, "refused", "a multi-service app names its main service");
  if (spec.healthService && !spec.services?.some((x) => x.name === spec.healthService)) throw new Problem(400, "refused", `health names service ${spec.healthService}, which the app does not run`);
}

type DockerAppsDeps = {
  cfg: Config;
  rt: Runtime;
  ctx(): Ctx;
  // A fresh out folder for the generation, made by the launcher alone.
  freshOut(id: string, gen: number, kind: string): string;
  stopBox(name: string): Promise<void>;
  rmBox(name: string): Promise<void>;
  // A run's newest container: an app's main one, never one of its other services.
  latest(list: Box[]): Box | undefined;
  logs(name: string, tail?: number, since?: number): Promise<string>;
};

/** Apps on the server's own Docker: each generation its containers on the app's network, the serving one kept stopped for a restore. */
export function dockerApps({ cfg, rt, ctx, freshOut, stopBox, rmBox, latest, logs }: DockerAppsDeps): Apps {
  async function restartPolicies(list: Box[]): Promise<Map<string, string>> {
    if (!list.length) return new Map();
    // With its retry limit (`on-failure:3`), which a bare name would lose.
    const r = await docker(["inspect", "-f", "{{.Name}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.RestartPolicy.MaximumRetryCount}}", ...list.map((b) => b.name)]);
    return new Map(
      r.stdout.split("\n").filter(Boolean).map((l) => {
        const [name = "", policy = "", max = "0"] = l.split(" ");
        return [name.replace(/^\//, ""), policy === "on-failure" && Number(max) > 0 ? `on-failure:${max}` : policy || "no"];
      }),
    );
  }
  // Starts what the replaced generation ran again (its other services first, as they started), with their restart policies;
  // answers what did not come back.
  async function startAgain(running: Box[], policies: Map<string, string>): Promise<string[]> {
    const lost: string[] = [];
    if (!running.length) return lost;
    // In the order they first started (their label; one with none, an older single container, last).
    const labels = await docker(["inspect", "-f", `{{.Name}} {{index .Config.Labels "${EXTRA.order}"}}`, ...running.map((b) => b.name)]);
    const at = new Map(labels.stdout.split("\n").filter(Boolean).map((l) => [l.split(" ")[0]?.replace(/^\//, "") ?? "", Number(l.split(" ")[1] || 1e9)]));
    for (const b of [...running].sort((a, b) => (at.get(a.name) ?? 1e9) - (at.get(b.name) ?? 1e9))) {
      const policy = policies.get(b.name);
      if (policy && policy !== "no") await docker(["update", "--restart", policy, b.name]);
      const r = await docker(["start", b.name], { timeoutMs: 30_000 });
      if (r.exitCode !== 0) lost.push(`${b.name}: ${r.stderr.trim().slice(0, 200)}`);
    }
    return lost;
  }
  // A replacement that did not start: the replaced generation runs again, and the failure stands, saying what did not come back.
  async function restore(id: string, running: Box[], policies: Map<string, string>, e: unknown): Promise<never> {
    const lost = await startAgain(running, policies);
    writeRetained(cfg.state, id, null);
    if (lost.length && e instanceof Problem) throw new Problem(e.status, e.code, `${e.message}; the running generation did not start again: ${lost.join("; ")}`);
    throw e;
  }
  // The caller's verdict on generation `from` failed: it goes, and the kept generation `gen` runs again at its own addresses.
  // Repeating it once done answers the same status.
  async function restoreApp(id: string, gen: number) {
    const kept = Retained.safeParse(readConfinedJson(dirname(retainedFile(cfg.state, id)), "retained.json", 64 * 1024));
    if (!kept.success || kept.data.gen !== gen) throw new Problem(409, "nothing_kept", `app run ${id} keeps no generation ${gen} to restore`);
    for (const b of (await rt.list(id)).filter((x) => x.gen > gen)) await rmBox(b.name);
    const all = await rt.list(id);
    const back = kept.data.back.flatMap((k) => all.filter((b) => b.name === k.name));
    if (back.length !== kept.data.back.length) throw new Problem(409, "nothing_kept", `app run ${id}'s generation ${gen} is no longer kept whole`);
    const lost = await startAgain(back, new Map(kept.data.back.map((k) => [k.name, k.restart])));
    if (lost.length) throw new Problem(500, "restore_failed", `generation ${gen} did not start again: ${lost.join("; ")}`);
  }

  // A service a later one waits on: healthy (its healthcheck) or finished well, within a bound, else the start fails.
  // Never past the caller's own wait for the start (its window and the cutover after it), so a start it gave up on never cuts over.
  const waitEnd = (startBy: number | undefined) => Math.min(Date.now() + WAIT_MS, (startBy ?? Infinity) + 30_000);
  async function waitFor(name: string, service: string, want: "healthy" | "completed", startBy: number | undefined) {
    for (const end = waitEnd(startBy); ; await new Promise((r) => setTimeout(r, 1000))) {
      const r = await docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", name]);
      const [status = "", code = "", health = ""] = r.stdout.trim().split(" ");
      if (want === "completed" && status === "exited") {
        if (code === "0") return;
        throw new Problem(500, "docker_run_failed", `service ${service} exited ${code} before the services that wait on it could start`);
      }
      if (want === "healthy" && health === "healthy") return;
      if (want === "healthy" && (health === "unhealthy" || (r.exitCode === 0 && !health))) throw new Problem(500, "docker_run_failed", `service ${service} ${health ? "is unhealthy" : "has no healthcheck"}, and a later service waits for it to be healthy`);
      if (want === "healthy" && status === "exited") throw new Problem(500, "docker_run_failed", `service ${service} exited ${code} before it was healthy`);
      if (Date.now() > end) throw new Problem(500, "docker_run_failed", `service ${service} was not ${want} in the time the start has`);
    }
  }
  // The main service ready for the services that wait on it: its health path answers 2xx, or, when its health is another
  // service's (which may not have started yet), it answers on its own serving port.
  async function waitMain(id: string, gen: number, startBy: number | undefined) {
    for (const end = waitEnd(startBy); ; await new Promise((r) => setTimeout(r, 1000))) {
      const main = (await rt.list(id)).find((b) => b.gen === gen && b.service === null);
      const at = main ? await appAddress(main) : undefined;
      // Its health path when its health is its own (2xx), else any answer on its serving port.
      const own = at && !at.health.startsWith(`${at.address.split(":")[0]}:`) ? undefined : at?.health;
      if (at && (await fetch(`http://${own ?? `${at.address}/`}`, { redirect: "manual", signal: AbortSignal.timeout(HEALTH_MS) }).then((r) => (r.body?.cancel(), own ? r.ok : true), () => false))) return;
      if (main?.state === "exited") throw new Problem(500, "docker_run_failed", "the main service exited before it was healthy, and a later service waits for it");
      if (Date.now() > end) throw new Problem(500, "docker_run_failed", "the main service was not healthy in the time the start has, and a later service waits for it");
    }
  }


  async function prepareApp(id: string, gen: number, spec: AppSpec) {
    // Every service's image, already on this host: the kernel pins and pulls each before the start (`/app-pulls`), so a start never
    // waits on a download. A container
    // inherits its image's labels. The launcher finds its boxes by its own labels, so an image carrying one is refused before
    // anything is replaced; Docker Compose's (a base image built by compose has them) are blanked at run, so the app never
    // passes for a release service (compose matches a project by its value).
    const hold = await beginPreparing(cfg.state);
    if (!hold) throw new Problem(503, "busy", "an image sweep is running: start the app again");
    try {
      const blank = new Map<string, string[]>(), volumes = new Map<string, string[]>();
      for (const image of new Set([spec.image, ...(spec.services ?? []).map((x) => x.image)])) {
        if ((await docker(["image", "inspect", image])).exitCode !== 0) throw new Problem(409, "no_image", `image ${image} is not on this host: it is pulled before the app starts; deploy again`);
        hold.touch();
        const labels = await docker(["image", "inspect", "-f", "{{json .Config.Labels}}", image]);
        const keys = Object.keys(z.record(z.string(), z.string()).nullable().parse(JSON.parse(labels.stdout.trim() || "null")) ?? {});
        const taken = keys.find((k) => k.startsWith("aidenhq.") && !IMAGE_LABELS.has(k));
        if (labels.exitCode !== 0 || taken) throw new Problem(400, "refused", taken ? `image ${image} carries the label ${taken}, which only the launcher sets` : `image ${image} could not be read`);
        blank.set(image, keys.filter((k) => k.startsWith("com.docker.compose.")));
        // The image's own VOLUME paths: each the service's anonymous volume, kept across generations as compose kept it.
        const declared = await docker(["image", "inspect", "-f", "{{json .Config.Volumes}}", image]);
        volumes.set(image, Object.keys(z.record(z.string(), z.unknown()).nullable().catch(null).parse(JSON.parse(declared.stdout.trim() || "null")) ?? {}).filter((t) => AppVolume.shape.target.safeParse(t).success));
      }
      const subnet = await ensureAppNetwork(appNetwork(id), id, cfg.apps.pool, cfg.apps.members);
      if (spec.stateful) await ensureVolume(id, appVolume(id));
      for (const [key, x] of [["", { image: spec.image, volumes: spec.volumes }] as const, ...(spec.services ?? []).map((x) => [x.name, x] as const)])
        for (const v of [...(x.volumes ?? []), ...(volumes.get(x.image) ?? []).map((target): AppVolume => ({ target }))]) await ensureVolume(id, composeVolume(id, key, v), v.name);
      writeSecrets(id, gen, spec.secrets);
      return { hosts: memberHosts(subnet, cfg.apps.members), blank, volumes, done: hold.done };
    } catch (e) {
      hold.done();
      throw e;
    }
  }

  // A volume of the app's own: made with its label, or one it already holds. A named compose volume legacy compose made for
  // the app (its project and key, the local driver, no options) is the app's too, so its data stays where legacy left it.
  async function ensureVolume(id: string, name: string, key?: string) {
    const r = await docker(["volume", "inspect", name]);
    if (r.exitCode !== 0 && /no such volume/i.test(r.stderr)) {
      const v = await docker(["volume", "create", "--label", `${EXTRA.app}=${id}`, name]);
      if (v.exitCode !== 0) throw new Problem(500, "docker_volume_failed", v.stderr.trim());
      return;
    }
    if (r.exitCode !== 0) throw new Problem(500, "docker_volume_failed", r.stderr.trim());
    const [info] = VolumeInfo.parse(JSON.parse(r.stdout));
    const l = info?.Labels ?? {};
    const legacy = key !== undefined && l[COMPOSE_PROJECT] === id && l[COMPOSE_VOLUME] === key && info?.Driver === "local" && !Object.keys(info.Options ?? {}).length;
    if (l[EXTRA.app] !== id && !legacy) throw new Problem(409, "volume_taken", `volume ${name} is not this app's`);
  }

  // Every volume the app holds (its own label, or a legacy compose volume it would adopt), removed with the app.
  async function appVolumes(id: string): Promise<string[]> {
    const out: string[] = [];
    for (const label of [`${EXTRA.app}=${id}`, `${COMPOSE_PROJECT}=${id}`]) {
      const r = await docker(["volume", "ls", "--format", "{{.Name}} {{.Driver}}", "--filter", `label=${label}`]);
      if (r.exitCode !== 0) throw new Problem(500, "docker_volume_failed", r.stderr.trim());
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const [name = "", driver = ""] = line.split(" ");
        if (label.startsWith(EXTRA.app) || (name.startsWith(`${id}_`) && driver === "local")) out.push(name);
      }
    }
    return [...new Set(out)];
  }

  // Readable by any uid in the box (the app runs as its image's user); on the host the run's 0700 `app` folder keeps them.
  // Modes are set after creation, whatever the launcher's umask.
  function writeSecrets(id: string, gen: number, secrets: Record<string, string>) {
    const top = join(runDir(cfg.state, id), "app"), dir = secretsDir(cfg.state, id, gen);
    mkdirSync(top, { recursive: true });
    chmodSync(top, 0o700);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [k, v] of Object.entries(secrets)) {
      writeFileSync(join(dir, k), v);
      chmodSync(join(dir, k), 0o444);
    }
    chmodSync(join(dir, ".."), 0o755);
    chmodSync(dir, 0o755);
  }

  // A running app's `ip:port` on its own network, where its health answers (its health path, at its own port, or at another
  // service's address), inspected from Docker and the labels the launcher set.
  async function appAddress(b: Box): Promise<{ address: string; health: string } | undefined> {
    if (b.state !== "running") return undefined;
    const inspect = async (name: string) => {
      const r = await docker(["inspect", name]);
      return r.exitCode === 0 ? AppLabels.parse(JSON.parse(r.stdout))[0] : undefined;
    };
    const x = await inspect(b.name);
    const ip = x?.NetworkSettings.Networks?.[appNetwork(b.id)]?.IPAddress, l = x?.Config.Labels ?? {};
    if (!ip || !l[EXTRA.port]) return undefined;
    const svc = l[EXTRA.healthService];
    const at = svc ? (await inspect(serviceContainer(b.id, b.gen, svc)))?.NetworkSettings.Networks?.[appNetwork(b.id)]?.IPAddress : ip;
    const path = l[EXTRA.health] ?? "/";
    return { address: `${ip}:${l[EXTRA.port]}`, health: at ? `${at}:${l[EXTRA.healthPort] ?? l[EXTRA.port]}${path}` : "" };
  }

  // A generation is running only when every service of it runs (a one-shot service that finished well is done, not down);
  // healthy when its health answers and no service is down; its restarts are every service's together, so any restart shows.
  async function appStatus(b: Box): Promise<AppStatus> {
    const at = await appAddress(b);
    // Built from the inspected addresses and the labels the launcher set, never a URL from the caller.
    const answers = at?.health
      ? await fetch(`http://${at.health}`, { redirect: "manual", signal: AbortSignal.timeout(HEALTH_MS) })
          .then((res) => (res.body?.cancel(), res.ok))
          .catch(() => false)
      : false;
    const labels = await docker(["inspect", "-f", `{{index .Config.Labels "${EXTRA.services}"}}`, b.name]);
    const [main = "", ...expected] = labels.exitCode === 0 ? labels.stdout.trim().split(",").filter(Boolean) : [];
    if (!expected.length) return { gen: b.gen, state: b.state === "created" ? "missing" : b.state, healthy: answers, restarts: b.restarts, exitCode: b.exitCode, oom: b.oom, address: at?.address ?? null, startedAt: b.startedAt };
    const all = (await rt.list(b.id)).filter((x) => x.gen === b.gen);
    const one = (name: string, x: Box | undefined) => ({ name, state: !x || x.state === "created" ? ("missing" as const) : x.state, restarts: x?.restarts ?? 0, exitCode: x?.exitCode ?? null, oom: x?.oom ?? false });
    const services = [one(main, b), ...expected.map((n) => one(n, all.find((x) => x.service === n)))];
    // Docker's own word: a paused or restarting service is not up, though it counts as a running container. A one-shot that
    // finished well is done, not down.
    // A service that finished well and that its restart policy leaves finished (compose's own reading: a one-shot, or one
    // another waits on to finish) is done.
    const live = await docker(["inspect", "-f", `{{.Name}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{index .Config.Labels "${EXTRA.oneshot}"}}`, ...all.map((x) => x.name)]);
    const rows = live.stdout.split("\n").filter(Boolean).map((l) => l.replace(/^\//, "").split(" "));
    const up = new Set(rows.flatMap(([n = "", st]) => (st === "running" ? [n] : [])));
    const oneshot = new Set(rows.flatMap(([n = "", , policy, o]) => (o === "1" || policy === "no" || policy === "on-failure" ? [n] : [])));
    const done = (s: (typeof services)[number], i: number) => s.state === "exited" && s.exitCode === 0 && oneshot.has(nameOf(i));
    const nameOf = (i: number) => (i === 0 ? b.name : (all.find((x) => x.service === expected[i - 1])?.name ?? ""));
    const down = services.filter((s, i) => !(s.state === "running" && up.has(nameOf(i))) && !(i > 0 && done(s, i)));
    const first = down[0];
    return {
      // A paused or restarting service makes the generation not running.
      gen: b.gen, state: first ? (first.state === "running" ? "exited" : first.state) : "running", healthy: answers && !down.length, restarts: services.reduce((t, s) => t + s.restarts, 0),
      exitCode: first?.exitCode ?? null, oom: services.some((s) => s.oom), address: at?.address ?? null, startedAt: b.startedAt, services,
    };
  }

  // A start on this server: a running app keeps serving until its replacement's images, network, volumes and secrets are ready.
  async function start(id: string, gen: number, spec: AppSpec) {
    // Refused before anything of the running generation changes: an untrusted app runs only under gVisor.
    if (spec.untrusted && rt.runtimeClass !== "runsc") throw new Problem(400, "refused", "this app is untrusted: it runs only under gVisor (runsc), which this server lacks; install gVisor (see the install guide)");
    const have = await rt.list(id);
    const app = await prepareApp(id, gen, spec);
    try {
      if (spec.startBy !== undefined && Date.now() > spec.startBy) throw new Problem(409, "too_late", `the image for run ${id} is ready, but its start window passed: start it again`);
      // A generation that will not stop never runs beside the next (an app's would share its volumes). The serving generation
      // (the newest with a container running) is stopped, not removed: it stays restorable (`restore`) until the next start,
      // with its addresses held for it. Anything else goes now.
      const appGens = have.filter((b) => b.kind === "app" && b.state !== "created" && b.gen < gen);
      const servingGen = Math.max(-1, ...appGens.filter((b) => b.state === "running").map((b) => b.gen));
      const kept = appGens.filter((b) => b.gen === servingGen);
      // The replaced generation's addresses, taken by the new one only when it cannot be kept: its main's last of all.
      const old = await addressesOf(kept.filter((b) => b.state === "running"), appNetwork(id));
      const fixed = await addressesOf(kept, appNetwork(id), true);
      // What a failed replacement starts again: only what ran before it, each with its own restart policy.
      const back = kept.filter((b) => b.state === "running");
      const policies = await restartPolicies(back);
      writeRetained(cfg.state, id, kept.length ? { gen: servingGen, back: back.map((b) => ({ name: b.name, restart: policies.get(b.name) ?? "no" })) } : null);
      // The kept generation's addresses are held for its restore, claimed before anything stops. Only an app whose two generations do
      // not fit its network by themselves gives them up (the kept one goes once the new one started: nothing to restore, as on a first
      // deploy); one that fits but finds page checks holding addresses now is busy, and tried again.
      const count = 1 + (spec.services?.length ?? 0);
      let keeps = kept.length > 0;
      const held = await claimAddresses(appNetwork(id), count, { reserved: [...fixed.values(), ...old.values()] }).catch((e: unknown) => {
        if (!(e instanceof NoRoom)) throw e;
        if (kept.length + count <= APP_ADDRESSES) throw new Problem(503, "busy", `${e.message}: try again once the page checks on it end`);
        keeps = false;
        return undefined;
      });
      if (!keeps) writeRetained(cfg.state, id, null);
      try {
        // Stopped, a kept container stays stopped through a Docker restart (a sidecar's `always` would bring it back beside the new one).
        if (keeps && back.length) await docker(["update", "--restart", "no", ...back.map((b) => b.name)]);
        for (const b of kept) await stopBox(b.name);
        for (const b of have.filter((x) => !kept.includes(x))) await rmBox(b.name);
      } catch (e) {
        held?.release();
        // Some of the replaced generation may have stopped already: what ran runs again, with its own restart policies.
        return await restore(id, back, policies, e);
      }
      freshOut(id, gen, "app");
      // The replaced main's address stays out of reach: a route the gate still holds must never reach a new, unchecked container.
      const prev = latest(kept), prevMain = prev ? (old.get(prev.name) ?? (await addressesOf([prev], appNetwork(id), true)).get(prev.name)) : undefined;
      const last = [...old.entries()].filter(([n]) => n !== prev?.name).map(([, ip]) => ip);
      const claim = held ?? (await claimAddresses(appNetwork(id), count, { last, reserved: prevMain ? [prevMain] : [] }).catch((e: unknown) => restore(id, back, policies, noAddress(e))));
      const made: string[] = [];
      try {
        const base = ctx(), full = { kind: "app" as const, ...spec };
        const run = async (i: LaunchInputs) => {
          made.push(i.name);
          await rt.start(i).catch((e: unknown) => {
            throw e instanceof RuntimeFailed ? new Problem(500, "docker_run_failed", e.message) : e;
          });
        };
        // Every service names every other (and the main) by its name, at the addresses claimed for this generation.
        const [mainIp = "", ...others] = claim.ips;
        const services = spec.services ?? [];
        const hosts = [...app.hosts, ...(spec.service ? [`${spec.service}:${mainIp}`] : []), ...services.map((x, i) => `${x.name}:${others[i] ?? ""}`)];
        // A service another waits on to finish is a one-shot: its clean exit is done, not down.
        const oneshots = new Set([...(spec.needs ?? []), ...services.flatMap((x) => x.needs ?? [])].flatMap((n) => (n.condition === "completed" ? [n.service] : [])));
        let order = 0;
        // Before each service starts, what it depends on is healthy or finished (compose's depends_on conditions).
        const ready = async (needs: (typeof services)[number]["needs"]) => {
          for (const n of needs ?? []) await (n.service === spec.service ? waitMain(id, gen, spec.startBy) : waitFor(serviceContainer(id, gen, n.service), n.service, n.condition, spec.startBy));
        };
        const one = async (x: (typeof services)[number], i: number) => {
          await ready(x.needs);
          await run(serviceInputs(id, gen, { ...full, one: x }, { ...base, hosts, blankLabels: app.blank.get(x.image) ?? [], imageVolumes: app.volumes.get(x.image) ?? [], ip: others[i] ?? "", labels: { [EXTRA.order]: String(order++), ...(oneshots.has(x.name) ? { [EXTRA.oneshot]: "1" } : {}) } }));
        };
        for (const [i, x] of services.entries()) if (!x.late) await one(x, i);
        await ready(spec.needs);
        await run(launchInputs(id, gen, full, { ...base, hosts, blankLabels: app.blank.get(spec.image) ?? [], imageVolumes: app.volumes.get(spec.image) ?? [], ip: mainIp, labels: { [EXTRA.order]: String(order++) } }));
        for (const [i, x] of services.entries()) if (x.late) await one(x, i);
      } catch (e) {
        for (const n of made) await rt.remove(n).catch(() => undefined);
        await restore(id, back, policies, e instanceof Refused ? new Problem(400, "refused", e.message) : e);
      } finally {
        claim.release();
        // The generation's containers exist now, so the sweep may take its images once it no longer needs them.
        app.done();
      }
      if (!keeps) for (const b of kept) await rmBox(b.name);
      // The new generation's secrets, and the kept one's (its restore mounts them again).
      const mine = new Set([`g${gen}`, ...(keeps ? [`g${servingGen}`] : [])]);
      for (const g of listConfined(join(runDir(cfg.state, id), "app"), "")) if (/^g\d+$/.test(g) && !mine.has(g)) rmSync(join(runDir(cfg.state, id), "app", g), { recursive: true, force: true });
    } finally {
      app.done();
    }
  }

  // An app's script, run in its main container. Argv only, no shell. `timeout` runs inside the container and kills the script's
  // whole process group at the deadline (killing the docker CLI alone leaves the script running); npm's cache goes to /tmp (an
  // app's rootfs is read-only).
  async function run(b: Box, script: string, timeoutMs: number): Promise<AppRun> {
    const r = await docker(["exec", "-e", "npm_config_cache=/tmp/.npm", "-e", "npm_config_update_notifier=false", b.name, "timeout", "-k", "10", String(Math.ceil(timeoutMs / 1000)), "npm", "run", script], { timeoutMs: timeoutMs + 20_000, max: 16 * 1024 });
    return { exitCode: r.timedOut ? null : r.exitCode, timedOut: r.timedOut || r.exitCode === 124, output: Array.from((r.stdout + r.stderr).replaceAll("\0", "")).slice(-16 * 1024).join("") };
  }

  // An app's main service, one of its others by name, or (none named) each in turn, as `docker compose logs` gave them.
  async function appLogs(b: Box, service: string | null, tail: number, since: number | undefined) {
    const all = (await rt.list(b.id)).filter((x) => x.gen === b.gen && x.service !== null);
    const names = (await docker(["inspect", "-f", `{{index .Config.Labels "${EXTRA.services}"}}`, b.name])).stdout.trim().split(",").filter(Boolean);
    const main = names[0];
    if (service !== null && service !== main && !all.some((x) => x.service === service)) throw new Problem(400, "no_service", `app run ${b.id} has no service ${service.slice(0, 63)}`);
    if (service !== null && service !== main) return logs(serviceContainer(b.id, b.gen, service), tail, since);
    if (service !== null || !all.length) return logs(b.name, tail, since);
    const parts = [`== ${main ?? "main"} ==\n${await logs(b.name, tail, since)}`];
    for (const x of all) parts.push(`== ${x.service} ==\n${await logs(x.name, tail, since)}`);
    return parts.join("\n");
  }

  // The app's network and every volume it holds (data and compose volumes), gone with its last generation.
  async function purge(id: string) {
    await removeAppNetwork(appNetwork(id));
    for (const name of await appVolumes(id)) {
      const v = await docker(["volume", "rm", name]);
      if (v.exitCode !== 0) throw new Problem(500, "docker_volume_failed", v.stderr.trim());
    }
  }

  return { start, status: appStatus, address: appAddress, restore: restoreApp, run, purge, logs: appLogs };
}
