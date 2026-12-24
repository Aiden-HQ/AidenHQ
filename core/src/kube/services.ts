// The release's services on Kubernetes: the same plan compose writes (updater/compose.ts), each service a Deployment and a Service
// named as on compose. Mounts follow one rule: a vault file becomes the pod's own Secret (from the host's in-memory folder, never
// the backed-up claim), the master key and the host's keys come from the platform's Secrets, Postgres's data is the `pg` claim,
// every other path a subPath of `data` at the server's layout. A mount of the node's own paths is refused by name.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { masterKeyFile, type ComposeDoc, type Paths, type Service } from "../updater/index.ts";
import type { Obj } from "./client.ts";
import { DATA_CLAIM, DATA_ROOT, FILES_DIR, GEN_LABEL, HOSTED_RESERVED, NET_LABEL, GATE_PORTS, HOST_KEYS_SECRET, KERNEL_PORT, MASTER_KEY_SECRET, METRICS_PORT, NAME_LABEL, PG_CLAIM, POSTGRES_PORT, POSTGRES_SECRET, SERVER_ONLY, dnsLabel } from "./names.ts";
import { owned, placed, rewriteImage, subPathOf } from "./pods.ts";
import type { Placement } from "../../launcher/runtime.ts";

/** The server layout on the hosted claim, with the vault files in the host's in-memory folder. */
export const HOSTED_PATHS: Paths = { opt: "/opt/aidenhq", data: DATA_ROOT, secrets: FILES_DIR, dumps: `${DATA_ROOT}/dumps`, run: "/run/aidenhq" };
/** The kernel's database login and probe key: the host writes it from the Postgres Secret, once. */
export const KERNEL_ENV_SECRET = "aidenhq-kernel-env";

const ENV_FILES: Record<string, string> = { [`${HOSTED_PATHS.opt}/postgres.env`]: POSTGRES_SECRET, [`${HOSTED_PATHS.opt}/kernel.env`]: KERNEL_ENV_SECRET };
const PORTS: Record<string, number[]> = { postgres: [POSTGRES_PORT], kernel: [KERNEL_PORT, METRICS_PORT], gate: [GATE_PORTS.visitor, GATE_PORTS.app, GATE_PORTS.canary] };

type RenderCtx = {
  placement: Placement;
  gen: number;
  registry: string;
  /** Environment set over a service's own (the kernel's updater, launcher and board addresses on this host). */
  env: Record<string, Record<string, string>>;
  /** A vault file's content from the host's in-memory folder. */
  read(file: string): string;
  /** More single-key Secret files a service mounts on this host (the kernel's updater key). */
  mounts?: Record<string, { secret: string; key: string; path: string }[]>;
  /** Only these services (a partial apply: Postgres alone, or the release's own); absent: every one. */
  keep?: (service: string) => boolean;
};

export type Rendered = { deployments: Obj[]; services: Obj[]; secrets: Obj[]; disabled: { service: string; reason: string }[] };

/** A service this host does not schedule: what it needs from its node is not there. */
class Unplaceable extends Error {}

/** The compose fields the Kubernetes rendering reads, as compose.ts writes them. */
type View = { image?: string; entrypoint?: string[]; command?: string[]; environment?: Record<string, string>; env_file?: string[]; user?: string; volumes?: string[]; tmpfs?: string[]; shm_size?: string; read_only?: boolean; cap_drop?: string[]; security_opt?: string[]; group_add?: string[]; mem_limit?: string; cpus?: number; stop_grace_period?: string; healthcheck?: { test?: string[]; interval?: string; start_period?: string; start_interval?: string; timeout?: string; retries?: number }; networks?: string[] | Record<string, { aliases?: string[] }>; labels?: Record<string, string> };
// as: the plan's own output (compose.ts planCompose), never outside input
const view = (svc: Service): View => svc as View;

const durationSeconds = (d: unknown) => {
  const m = typeof d === "string" ? /^(\d+)(ms|s|m)$/.exec(d) : null;
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] === "ms" ? Math.max(1, Math.ceil(n / 1000)) : m[2] === "m" ? n * 60 : n;
};
const quantity = (mem: unknown) => (typeof mem === "string" ? mem.replace(/m$/, "Mi").replace(/g$/, "Gi") : undefined);
const probe = (hc: View["healthcheck"]) => {
  if (!hc?.test?.length) return undefined;
  const [how, ...rest] = hc.test;
  // Compose doubles `$` in its file; the pod runs the command as written.
  const command = how === "CMD-SHELL" ? ["sh", "-c", (rest[0] ?? "").replaceAll("$$", "$")] : how === "CMD" ? rest : hc.test;
  // A pod's readiness has no start phase: one with a `start_interval` is probed that often throughout, unready after failing
  // for its `start_period`.
  const early = durationSeconds(hc.start_interval);
  return { exec: { command }, periodSeconds: early ?? durationSeconds(hc.interval) ?? 10, timeoutSeconds: durationSeconds(hc.timeout) ?? 5, failureThreshold: early ? Math.ceil((durationSeconds(hc.start_period) ?? 0) / early) : (hc.retries ?? 3) };
};
const secretKey = (file: string) => file.replace(/[^A-Za-z0-9._-]/g, "_");

/** One service's pod template, its files Secret (or null), and the mounts it needs. Throws Unplaceable for a node path, or an
 * isolated service without a sandbox runtime. */
function podOf(name: string, raw: Service, ctx: RenderCtx): { template: Record<string, unknown>; files: Obj | null } {
  const svc = view(raw);
  // An isolated one (module-services.ts) runs only under the sandbox runtime; the chart's policy for its role is its network rule.
  const isolated = svc.labels?.["aidenhq.isolated"] === "true";
  if (isolated && !ctx.placement.runtimeClass) throw new Unplaceable(`${name} runs only under a sandbox runtime (the chart's placement.runtimeClass), which this host has none of`);
  const mounts: Record<string, unknown>[] = [];
  const volumes = new Map<string, Record<string, unknown>>();
  const files: Record<string, string> = {};
  const filesSecret = `${dnsLabel(name)}-files`;
  for (const spec of svc.volumes ?? []) {
    const [src = "", dst = "", mode] = spec.split(":");
    const readOnly = mode === "ro";
    // The updater's socket folder (hosted uses HTTP) and a server's resolver file (pod DNS is the kubelet's) have no place here.
    if (src === `${HOSTED_PATHS.run}/updater` || dst === "/etc/resolv.conf") continue;
    if (src === FILES_DIR) {
      volumes.set("files", { name: "files", emptyDir: { medium: "Memory" } });
      mounts.push({ name: "files", mountPath: dst });
    } else if (src.startsWith(`${FILES_DIR}/`)) {
      const key = secretKey(posix.relative(FILES_DIR, src));
      files[key] = ctx.read(src);
      volumes.set("own-files", { name: "own-files", secret: { secretName: filesSecret, defaultMode: 0o444 } });
      mounts.push({ name: "own-files", mountPath: dst, subPath: key, readOnly: true });
    } else if (src === masterKeyFile(HOSTED_PATHS)) {
      volumes.set("master-key", { name: "master-key", secret: { secretName: MASTER_KEY_SECRET, defaultMode: 0o444 } });
      mounts.push({ name: "master-key", mountPath: dst, subPath: "key", readOnly: true });
    } else if (src === `${DATA_ROOT}/launcher/key`) {
      volumes.set("host-keys", { name: "host-keys", secret: { secretName: HOST_KEYS_SECRET, defaultMode: 0o444 } });
      mounts.push({ name: "host-keys", mountPath: dst, subPath: "launcher", readOnly: true });
    } else if (src === `${DATA_ROOT}/postgres`) {
      volumes.set("pg", { name: "pg", persistentVolumeClaim: { claimName: PG_CLAIM } });
      mounts.push({ name: "pg", mountPath: dst });
    } else if (src.startsWith("/")) {
      if (src !== DATA_ROOT && !src.startsWith(`${DATA_ROOT}/`)) throw new Unplaceable(`${name} mounts the node's ${src}: a node path is not mounted on this host (Platform's Alloy collects host metrics)`);
      volumes.set("data", { name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } });
      mounts.push({ name: "data", mountPath: dst, subPath: subPathOf(src), readOnly });
    } else {
      // A named volume: its folder on the data claim.
      volumes.set("data", { name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } });
      mounts.push({ name: "data", mountPath: dst, subPath: `volumes/${dnsLabel(src)}`, readOnly });
    }
  }
  (ctx.mounts?.[name] ?? []).forEach((m, n) => {
    volumes.set(`extra-${n}`, { name: `extra-${n}`, secret: { secretName: m.secret, defaultMode: 0o444 } });
    mounts.push({ name: `extra-${n}`, mountPath: m.path, subPath: m.key, readOnly: true });
  });
  // A tmpfs's owner and mode (an emptyDir starts root's): set by an init container, root with only CHOWN (no fsGroup).
  const owners: string[] = [];
  const ownerMounts: Record<string, unknown>[] = [];
  (svc.tmpfs ?? []).forEach((t, n) => {
    const [path = "", opts = ""] = t.split(":");
    const opt = (k: string) => new RegExp(`(?:^|,)${k}=([0-9a-z]+)`).exec(opts)?.[1];
    const size = opt("size");
    volumes.set(`tmp-${n}`, { name: `tmp-${n}`, emptyDir: { medium: "Memory", ...(size ? { sizeLimit: quantity(size.replace(/k$/, "Ki")) } : {}) } });
    mounts.push({ name: `tmp-${n}`, mountPath: path });
    const [uid, gid, mode] = [opt("uid"), opt("gid"), opt("mode")];
    if (uid || mode) {
      ownerMounts.push({ name: `tmp-${n}`, mountPath: path });
      // The mode first: once root no longer owns the folder, a chmod would need FOWNER.
      if (mode) owners.push(`chmod ${mode} ${path}`);
      if (uid) owners.push(`chown ${uid}:${gid ?? uid} ${path}`);
    }
  });
  if (svc.shm_size) {
    volumes.set("shm", { name: "shm", emptyDir: { medium: "Memory", sizeLimit: quantity(svc.shm_size) } });
    mounts.push({ name: "shm", mountPath: "/dev/shm" });
  }
  const envFrom = (svc.env_file ?? []).map((f) => {
    const secret = ENV_FILES[f];
    if (!secret) throw new Error(`${name} reads ${f}, which hosted has no Secret for`);
    return { secretRef: { name: secret } };
  });
  const env = { ...(svc.environment ?? {}), ...(ctx.env[name] ?? {}) };
  const [uid, gid] = typeof svc.user === "string" ? svc.user.split(":").map(Number) : [];
  const dropAll = svc.cap_drop?.includes("ALL");
  const noNewPrivs = (svc.security_opt ?? []).some((x) => x.startsWith("no-new-privileges"));
  const ports = PORTS[name] ?? [];
  const container = {
    name,
    image: rewriteImage(String(svc.image), ctx.registry),
    ...(svc.entrypoint ? { command: svc.entrypoint } : {}),
    ...(svc.command ? { args: svc.command } : {}),
    env: Object.entries(env).map(([k, value]) => ({ name: k, value: String(value) })),
    ...(envFrom.length ? { envFrom } : {}),
    ...(ports.length ? { ports: ports.map((containerPort) => ({ containerPort })) } : {}),
    volumeMounts: mounts,
    resources: { requests: { cpu: "50m", memory: "128Mi" }, ...(svc.mem_limit || svc.cpus ? { limits: { ...(svc.mem_limit ? { memory: quantity(svc.mem_limit) } : {}), ...(svc.cpus ? { cpu: String(svc.cpus) } : {}) } } : {}) },
    ...(probe(svc.healthcheck) ? { readinessProbe: probe(svc.healthcheck) } : {}),
    securityContext: {
      ...(uid !== undefined ? { runAsUser: uid, runAsGroup: gid ?? uid, runAsNonRoot: uid !== 0 } : {}),
      ...(svc.read_only ? { readOnlyRootFilesystem: true } : {}),
      ...(noNewPrivs ? { allowPrivilegeEscalation: false } : {}),
      ...(dropAll ? { capabilities: { drop: ["ALL"] } } : {}),
      // gVisor releases since 20261130 apply a pod's seccomp profile inside the sandbox, refusing a program's own sandbox.
      ...(isolated ? { seccompProfile: { type: "Unconfined" } } : {}),
    },
  };
  const nets = svc.networks;
  const moduleNet = isolated || new Set<string>(HOSTED_RESERVED).has(name) ? undefined : (Array.isArray(nets) ? nets : Object.keys(nets ?? {})).find((n) => n !== "internal");
  const filesHash = Object.keys(files).length ? createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16) : undefined;
  const template = {
    // No generation label on the pod: an apply that changes nothing of a service never restarts it.
    // A module service's network (its module's own): the chart lets the services of one module reach each other by it.
    metadata: { labels: { ...Object.fromEntries(Object.entries(owned(name, "release", 0)).filter(([k]) => k !== GEN_LABEL)), ...(moduleNet ? { [NET_LABEL]: moduleNet } : {}), ...(isolated ? { "aidenhq.ai/role": "isolated" } : {}) }, ...(filesHash ? { annotations: { "aidenhq.ai/files": filesHash } } : {}) },
    spec: placed(
      {
        ...(svc.group_add ? { securityContext: { supplementalGroups: svc.group_add.map(Number) } } : {}),
        ...(durationSeconds(svc.stop_grace_period) ? { terminationGracePeriodSeconds: durationSeconds(svc.stop_grace_period) } : {}),
        ...(owners.length
          ? {
              initContainers: [
                {
                  name: "tmpfs",
                  image: container.image,
                  command: ["sh", "-c", owners.join(" && ")],
                  volumeMounts: ownerMounts,
                  resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
                  securityContext: { runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["CHOWN"] } },
                },
              ],
            }
          : {}),
        containers: [container],
        volumes: [...volumes.values()],
      },
      ctx.placement,
    ),
  };
  const filesObj: Obj | null = Object.keys(files).length ? { apiVersion: "v1", kind: "Secret", metadata: { name: filesSecret, labels: owned(name, "release", ctx.gen) }, type: "Opaque", stringData: files } : null;
  return { template, files: filesObj };
}

/** The release's objects for `doc`: what a server alone needs (Caddy, the front door, the launcher) is left out. */
export function renderServices(doc: ComposeDoc, ctx: RenderCtx): Rendered {
  const out: Rendered = { deployments: [], services: [], secrets: [], disabled: [] };
  const names = new Set<string>();
  for (const [name, svc] of Object.entries(doc.services).sort(([a], [b]) => a.localeCompare(b))) {
    if (SERVER_ONLY.has(name) || (ctx.keep && !ctx.keep(name))) continue;
    let pod: ReturnType<typeof podOf>;
    try {
      pod = podOf(name, svc, ctx);
    } catch (e) {
      if (!(e instanceof Unplaceable)) throw e;
      out.disabled.push({ service: name, reason: e.message });
      continue;
    }
    const id = dnsLabel(name);
    const labels = owned(name, "release", ctx.gen);
    out.deployments.push({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: id, labels },
      spec: { replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: { [NAME_LABEL]: id } }, template: pod.template },
    });
    if (pod.files) out.secrets.push(pod.files);
    // The service's own name, and each alias it answers to on its module network (its short name, the kernel's derived address).
    const nets = view(svc).networks;
    const aliases = nets && !Array.isArray(nets) ? Object.values(nets).flatMap((n) => n.aliases ?? []) : [];
    if (names.has(id)) throw new Error(`${name} would take the name ${id}, which another service has`);
    // A short alias another module's service already has stays that one's (one namespace has one name space); the derived address
    // the kernel calls is always unique.
    for (const alias of [id, ...aliases.map(dnsLabel).filter((a) => a !== id && !names.has(a) && !(a in doc.services))]) {
      names.add(alias);
      const ports = PORTS[name] ?? [];
      out.services.push({
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: alias, labels },
        // No ports declared: a headless Service, so the name resolves to the pod and its own ports answer (its policy decides).
        spec: ports.length ? { selector: { [NAME_LABEL]: id }, ports: ports.map((port) => ({ name: `p${port}`, port, targetPort: port })) } : { clusterIP: "None", selector: { [NAME_LABEL]: id } },
      });
    }
  }
  return out;
}
