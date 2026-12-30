// Apps on Kubernetes: each generation of an app is one Deployment (one replica) and one Service, named `app--<run>-g<gen>`, so a
// generation's address never reaches another generation's pod. A start stops the serving generation first (they share the app's
// folders on the data claim) and keeps it at zero replicas for a restore; the gate's route table names the new address once the
// kernel records it. Secrets are the generation's own Secret, never a file on the backed-up claim. One-service apps only: a
// compose app with other services is refused by name.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { LABEL } from "../../launcher/protocol.ts";
import type { AppRun, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { podName, Problem, RuntimeFailed, type Box, type Apps, type LaunchInputs, type Placement } from "../../launcher/runtime.ts";
import type { KubeClient, Obj } from "./client.ts";
import { COMPONENT_LABEL, APP_LABEL, APP_PREFIX, APP_ROLE, DATA_CLAIM, DATA_ROOT, NAME_LABEL, OWNER, OWNER_LABEL, PART_LABEL, ROLE_LABEL, RUN_ANNOTATION, WANT_ANNOTATION, dnsLabel } from "./names.ts";
import { boxImage, containerOf, keptLabels, memoryMbOf, owned, placed } from "./pods.ts";
import { removeTree } from "./volumes.ts";

type AppsOpts = {
  placement: Placement;
  registry: string;
  gen?: () => number;
  /** Where the data claim is mounted in the host (tests: a temporary folder). */
  dataRoot?: string;
  /** While the instance is held no app starts. */
  held?: () => Promise<boolean>;
  /** Whether `url` answers 2xx (the health look; tests answer it themselves). */
  probe?: (url: string) => Promise<boolean>;
  /** How long a start waits for the stopped generation's pod to go. */
  waitMs?: number;
  pollMs?: number;
  /** What the host remembers of a name's ids in an image (by digest and user): the lookup pod runs once per image. */
  ids?: { get(key: string): Promise<string | undefined>; set(key: string, ids: string): Promise<void> };
};

const APPS = { [OWNER_LABEL]: OWNER, [PART_LABEL]: "app" };
const PORT = "aidenhq.port", HEALTH = "aidenhq.health", HEALTH_PORT = "aidenhq.health-port";
const SECRETS = "/run/secrets";
const NUMERIC = /^\d+(:\d+)?$/;
const ACCOUNT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/;
// The ids of `name[:group]` in the image: a number is itself, a name is read by `id` and `getent` (argv, never spliced in).
const LOOKUP = 'u=$1; case "$u" in *[!0-9]*) u=$(id -u "$1");; esac; g=$2; if [ -z "$g" ]; then g=$(id -g "$1"); else case "$g" in *[!0-9]*) g=$(getent group "$2" | cut -d: -f3);; esac; fi; [ -n "$u" ] && [ -n "$g" ] && echo "ids=$u:$g"';

/** A generation's Deployment and Service name. */
const appObject = (id: string, gen: number) => podName(`${APP_PREFIX}${id}-g${gen}`);
/** An app's folder on the data claim: its volumes (its `/data` and its compose volumes), removed with the app. */
const appFolder = (id: string) => `apps/${dnsLabel(id)}`;

const httpProbe = (url: string) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) }).then((r) => (void r.body?.cancel(), r.ok), () => false);

export function kubeApps(k: KubeClient, o: AppsOpts): Apps & { boxes(id?: string): Promise<Box[]>; deployment(name: string): Promise<Obj | undefined>; stop(name: string): Promise<void>; remove(name: string): Promise<void>; podOf(name: string): Promise<string | undefined> } {
  const root = o.dataRoot ?? DATA_ROOT;
  const probe = o.probe ?? httpProbe;
  const known = new Map<string, string>();
  const ids = o.ids ?? { get: async (key: string) => known.get(key), set: async (key: string, v: string) => void known.set(key, v) };
  const wait = o.waitMs ?? 120_000;
  const poll = o.pollMs ?? 1000;

  const of = async (id?: string) => (await k.list("deployments", id ? { ...APPS, [APP_LABEL]: dnsLabel(id) } : APPS)).filter((d) => !id || d.metadata.annotations?.[LABEL.sandbox] === id);
  const genOf = (d: Obj) => Number(d.metadata.annotations?.[LABEL.gen] ?? 0);
  const want = (d: Obj) => d.metadata.annotations?.[WANT_ANNOTATION] ?? "up";
  const pods = async (d: Obj) => k.list("pods", { [NAME_LABEL]: d.metadata.name });

  async function setReplicas(d: Obj, replicas: number, wanted: "up" | "down") {
    const live = await k.get("deployments", d.metadata.name);
    if (!live) return;
    const t = live.spec?.template ?? {};
    // Placed again on the host's node: a node move left it pinned to the old one.
    await k.replace("deployments", { ...live, metadata: { ...live.metadata, annotations: { ...live.metadata.annotations, [WANT_ANNOTATION]: wanted } }, spec: { ...live.spec, replicas, template: { ...t, spec: placed(t.spec ?? {}, o.placement) } } });
  }
  async function gone(d: Obj) {
    for (const end = Date.now() + wait; (await pods(d)).length; await Bun.sleep(poll)) if (Date.now() > end) throw new RuntimeFailed(`${d.metadata.name}'s pod did not stop in time`);
  }
  async function drop(name: string) {
    for (const kind of ["deployments", "services", "secrets"] as const) await k.delete(kind, kind === "secrets" ? `${name}-secrets` : name);
  }

  async function boxOf(d: Obj): Promise<Box> {
    const a = d.metadata.annotations ?? {};
    const p = (await pods(d))[0];
    const st = p?.status?.containerStatuses?.[0];
    const replicas = d.spec?.replicas ?? 1;
    return {
      name: a[RUN_ANNOTATION] ?? d.metadata.name,
      cid: d.metadata.uid ?? d.metadata.name,
      id: a[LABEL.sandbox] ?? "",
      gen: genOf(d),
      kind: "app",
      deadline: null, config: null, image: null, service: null,
      // Scaled to zero: stopped (a kept generation). A pod still being scheduled or pulled is a start in progress.
      state: replicas > 0 ? "running" : "exited",
      exitCode: replicas > 0 ? null : (st?.state?.terminated?.exitCode ?? null),
      oom: st?.state?.terminated?.reason === "OOMKilled",
      memoryMb: memoryMbOf(d.spec?.template?.spec),
      restarts: st?.restartCount ?? 0,
      startedAt: st?.state?.running?.startedAt ?? null,
      finishedAt: null,
    };
  }

  // A user given by name is a uid:gid in a pod's securityContext: a short pod from the app's own image reads it (same placement, no
  // token, no volumes), once per image digest and user.
  async function userIds(image: string, user: string): Promise<string> {
    const [name = "", group = ""] = user.split(":");
    const digest = image.match(/@sha256:([0-9a-f]{64})$/)?.[1];
    const key = `${digest ?? image}/${user}`;
    const kept = await ids.get(key);
    if (kept) return kept;
    if (!ACCOUNT.test(name) || (group && !ACCOUNT.test(group))) throw new Problem(400, "refused", `user ${user} is not a user name`);
    const pod = dnsLabel(`aidenhq-uid-${digest?.slice(0, 12) ?? "x"}-${name}-${crypto.randomUUID().slice(0, 6)}`);
    await k.delete("pods", pod, { graceSeconds: 0 });
    await k.create("pods", {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: pod, labels: owned(pod, "oneshot", o.gen?.() ?? 0, { [COMPONENT_LABEL]: "ids" }) },
      spec: placed({ restartPolicy: "Never", activeDeadlineSeconds: 60, containers: [{ name: "ids", image: boxImage(image, o.registry), command: ["sh", "-c", LOOKUP, "sh", name, group], resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "1", memory: "64Mi" } }, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } }] }, o.placement),
    });
    let phase = "";
    let log = "";
    try {
      for (const end = Date.now() + 90_000; ; await Bun.sleep(poll)) {
        phase = (await k.get("pods", pod))?.status?.phase ?? "Gone";
        if (phase === "Succeeded" || phase === "Failed" || phase === "Gone") break;
        if (Date.now() > end) break;
      }
      if (phase === "Succeeded") for await (const c of k.logs(pod)) log += c;
    } finally {
      await k.delete("pods", pod, { graceSeconds: 0 }).catch(() => undefined);
    }
    const found = log.match(/^ids=(\d+:\d+)$/m)?.[1];
    if (!found) throw new Problem(400, "refused", `user ${user} is not known in the app's image (or the image has no sh, id and getent to look it up): give a uid, such as 1000`);
    await ids.set(key, found);
    return found;
  }

  const find = async (name: string) => (await of()).find((d) => d.metadata.annotations?.[RUN_ANNOTATION] === name);
  const addressOf = (d: Obj) => {
    const a = d.metadata.annotations ?? {};
    const port = a[PORT] ?? "";
    return { address: `${d.metadata.name}:${port}`, health: `${d.metadata.name}:${a[HEALTH_PORT] ?? port}${a[HEALTH] ?? "/"}` };
  };

  async function status(b: Box): Promise<AppStatus> {
    const d = await find(b.name);
    const box = d ? await boxOf(d) : b;
    const pod = d ? (await pods(d))[0] : undefined;
    const up = box.state === "running" && pod?.status?.phase === "Running";
    // The generation's Service is its address from the moment it is scaled up (a restore answers it at once); health says whether it answers.
    const at = d && box.state === "running" ? addressOf(d) : undefined;
    return { gen: box.gen, state: !d ? "missing" : up ? "running" : "exited", healthy: at && up ? await probe(`http://${at.health}`) : false, restarts: box.restarts, exitCode: box.exitCode, oom: box.oom, address: at?.address ?? null, startedAt: box.startedAt };
  }

  async function podOf(name: string) {
    const d = await find(name);
    return d ? (await pods(d))[0]?.metadata.name : undefined;
  }

  return {
    boxes: async (id) => Promise.all((await of(id)).map(boxOf)),
    deployment: find,
    podOf,
    async stop(name) {
      const d = await find(name);
      if (d) await setReplicas(d, 0, "down");
    },
    async remove(name) {
      const d = await find(name);
      if (d) await drop(d.metadata.name);
    },

    async start(id: string, gen: number, spec: AppSpec, i: LaunchInputs) {
      if (spec.services?.length || spec.healthService || spec.needs?.length) throw new Problem(400, "refused", "a multi-service app (compose services beside the main one) does not run on this host yet: deploy its main service alone");
      if (await o.held?.()) throw new Problem(503, "busy", "the instance is held (paused, upgrading or offboarded): no app starts until it resumes");
      // A start whose window passed (it waited its turn) never cuts over, and never makes a lookup pod.
      if (spec.startBy !== undefined && Date.now() > spec.startBy) throw new Problem(409, "too_late", `the image for run ${id} is ready, but its start window passed: start it again`);
      if (spec.user && !NUMERIC.test(spec.user)) i = { ...i, user: await userIds(i.image, spec.user) };
      // The lookup can be cold (its image pulled): a start whose window passed while it ran never cuts over the serving generation.
      if (spec.startBy !== undefined && Date.now() > spec.startBy) throw new Problem(409, "too_late", `the image for run ${id} is ready, but its start window passed: start it again`);
      const name = appObject(id, gen);
      const all = await of(id);
      if (all.some((d) => genOf(d) > gen)) throw new Problem(409, "stale_gen", `run ${id} is at a higher generation`);
      if (all.some((d) => genOf(d) === gen)) return;
      // The serving generation (the newest wanted up) is stopped and kept for a restore; any other earlier one goes.
      const serving = all.filter((d) => want(d) === "up").sort((a, b) => genOf(b) - genOf(a))[0];
      for (const d of all) if (d !== serving) await drop(d.metadata.name);
      try {
        if (serving) {
          await setReplicas(serving, 0, "down");
          await gone(serving);
        }
        // The app's folders, writable by whatever user its image runs as (no fsGroup on this host).
        for (const v of i.volumes) {
          const dir = join(root, appFolder(id), v.name);
          mkdirSync(dir, { recursive: true });
          chmodSync(dir, 0o777);
        }
        const labels = { ...keptLabels(i.labels), ...owned(name, "app", o.gen?.() ?? 0, { [ROLE_LABEL]: APP_ROLE, [APP_LABEL]: dnsLabel(id) }) };
        const annotations = { ...i.labels, [RUN_ANNOTATION]: i.name, [WANT_ANNOTATION]: "up", [PORT]: String(spec.port), [HEALTH]: spec.health, ...(spec.healthPort ? { [HEALTH_PORT]: String(spec.healthPort) } : {}) };
        const secret = `${name}-secrets`;
        await k.delete("secrets", secret);
        await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: secret, labels }, type: "Opaque", stringData: spec.secrets });
        const mounts = [
          // Each volume's folder is its own name (compose names are already file names: never two volumes in one folder).
          ...i.volumes.map((v) => ({ name: "data", mountPath: v.target, subPath: `${appFolder(id)}/${v.name}`, readOnly: v.readOnly })),
          { name: "secrets", mountPath: SECRETS, readOnly: true },
        ];
        const { container, volumes } = containerOf(i, { name: "app", registry: o.registry, mounts });
        const template = {
          metadata: { labels, annotations },
          spec: placed({
            containers: [{ ...container, ports: [{ containerPort: spec.port }] }],
            volumes: [{ name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } }, { name: "secrets", secret: { secretName: secret, defaultMode: 0o444 } }, ...volumes],
          }, o.placement),
        };
        await k.create("deployments", { apiVersion: "apps/v1", kind: "Deployment", metadata: { name, labels, annotations }, spec: { replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: { [NAME_LABEL]: name } }, template } });
        await k.create("services", { apiVersion: "v1", kind: "Service", metadata: { name, labels }, spec: { selector: { [NAME_LABEL]: name }, ports: [...new Set([spec.port, spec.healthPort ?? spec.port])].map((port) => ({ name: `p${port}`, port, targetPort: port })) } });
      } catch (e) {
        await drop(name).catch(() => undefined);
        // What served runs again: a failed start never leaves the app down.
        if (serving) await setReplicas(serving, 1, "up").catch(() => undefined);
        throw e;
      }
    },

    status,
    async address(b) {
      const d = await find(b.name);
      return d && (d.spec?.replicas ?? 1) > 0 ? addressOf(d) : undefined;
    },

    async restore(id, gen, from) {
      const all = await of(id);
      const kept = all.find((d) => genOf(d) === gen);
      if (!kept || (kept.spec?.replicas ?? 1) > 0) throw new Problem(409, "nothing_kept", `app run ${id} keeps no generation ${gen} to restore`);
      // The failed generation's pod is gone before the kept one starts: they share the app's folders.
      for (const d of all.filter((x) => genOf(x) > gen)) {
        await setReplicas(d, 0, "down");
        await gone(d);
        await drop(d.metadata.name);
      }
      void from;
      await setReplicas(kept, 1, "up");
    },

    async run(b, script, timeoutMs): Promise<AppRun> {
      const pod = (await podOf(b.name)) ?? "";
      if (!pod) throw new Problem(409, "not_running", `app run ${b.id} has no pod`);
      // Argv only; `timeout` inside the box kills the script's whole group at the deadline.
      const io = await k.exec(pod, ["env", "npm_config_cache=/tmp/.npm", "npm_config_update_notifier=false", "timeout", "-k", "10", String(Math.ceil(timeoutMs / 1000)), "npm", "run", script], { container: "app" });
      let out = "";
      const read = async (s: ReadableStream<Uint8Array>) => {
        const d = new TextDecoder();
        for await (const c of s) out = (out + d.decode(c, { stream: true })).slice(-16 * 1024);
      };
      const timer = setTimeout(() => io.close(), timeoutMs + 20_000);
      try {
        const [code] = await Promise.all([io.exit, read(io.stdout), read(io.stderr)]);
        return { exitCode: code === 124 ? 124 : code, timedOut: code === null || code === 124, output: Array.from(out.replaceAll("\0", "")).slice(-16 * 1024).join("") };
      } finally {
        clearTimeout(timer);
      }
    },

    // Its files are the app's own user's, whichever that is.
    purge: (id) => removeTree(join(root, appFolder(id))),
  };
}
