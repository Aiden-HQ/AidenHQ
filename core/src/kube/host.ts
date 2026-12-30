// The updater's Host on Kubernetes: the same engine (run.ts) drives a hosted install. The host pod runs the release's own `aidenhq`
// image, so the steps that need it (migrate, provision, open, the vault's named inputs, the settings seed) run as its child
// processes; the database steps that need Postgres's own tools (dump, restore) and the image check run as one-shot pods on the
// person's node; everything a release runs is rendered from the shared plan (services.ts).
import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { neededImages, CoreManifest, Refused, RestartUnknown, archKey, type Host, planCompose, provisionPlan, ROLES_SQL, restorableRoles, volumeOwners } from "../updater/index.ts";
import { BASELINE_MIGRATION, readyState, until, errText } from "../kinds/index.ts";
import { within } from "../proc/index.ts";
import { probeReady } from "../lifecycle/index.ts";
import { apply, type KubeClient, type Obj } from "./client.ts";
import { WANT_ANNOTATION, COMPONENT_LABEL, DATA_ROOT, FILES_DIR, GEN_LABEL, HOSTED_RESERVED, HOST_KEYS_SECRET, LAUNCHER_PORT, BOX_PORT, OWNER, OWNER_LABEL, PART_LABEL, POSTGRES_SECRET, UPDATER_KEY_FILE, UPDATER_PORT, dnsLabel } from "./names.ts";
import { annotated, owned, placed, rewriteImage } from "./pods.ts";
import { HOSTED_PATHS, KERNEL_ENV_SECRET, renderServices, type Rendered } from "./services.ts";
import type { Placement } from "../../launcher/runtime.ts";
import type { KubeStore } from "./store.ts";

export type Cli = (args: string[], o?: { stdin?: string; env?: Record<string, string> }) => Promise<{ code: number; out: string; err: string }>;

type KubeHostOpts = {
  k: KubeClient;
  store: KubeStore;
  placement: Placement;
  registry: string;
  /** The image this host pod runs (the release's `aidenhq`). */
  selfImage: string;
  /** The release the platform asks for (the chart's `release` value). */
  desired: () => CoreManifest;
  /** The board's origin (`https://<handle>.<domain>`) and the domain apps are served under (`<handle>.<domain>`). */
  origin: string;
  appDomain: string;
  /** `aidenhq <args>` on this image, with the host's database login and master key. */
  cli: Cli;
  /** A query on the install's database as its owner. */
  sql: (text: string) => Promise<Record<string, unknown>[]>;
  /** The settings the platform seeds once (exposure, login, oidc_*, …). */
  settings: Record<string, unknown>;
  /** The Secret whose keys are vault names imported once (oidc_client_secret, relay_key, ops_key, metrics_key, openrouter_key, …). */
  inputsSecret: string;
  kernelUrl?: string;
  /** Where the data claim is mounted here, and where the vault files are projected (tests: temporary folders). */
  dataRoot?: string;
  filesDir?: string;
  /** The data claim's size (default: statfs of its mount). */
  disk?: () => Promise<{ free: number; total: number }>;
  /** How long to wait for a rollout or a one-shot pod; how often to look. */
  waitMs?: number;
  pollMs?: number;
  /** A one-shot pod's log once it has ended (tests read their own). */
  told?: (id: string, text: string) => Promise<void>;
};

const RELEASE = { [OWNER_LABEL]: OWNER, [PART_LABEL]: "release" };
const APPS = { [OWNER_LABEL]: OWNER, [PART_LABEL]: "app" };
const HOSTED: ReadonlySet<string> = new Set(HOSTED_RESERVED);
const DUMP = "pre-upgrade.dump";
const ROLES = "pre-upgrade.roles.sql";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

/** The kernel's address on this host. */
const kernelUrlOf = (o: { kernelUrl?: string }) => o.kernelUrl ?? "http://kernel:3000";

export type KubeHost = Host & {
  bootstrap(release: CoreManifest): Promise<void>;
  /** The release's module services again for the owner's latest settings push (the running release, `up` without a restart). */
  applyConfig(release: CoreManifest): Promise<void>;
  /** Every release workload but Postgres at 0 (and the box pods gone): a pause. Returns what it stopped. */
  pause(): Promise<string[]>;
  /** Whether each workload the last apply rendered is rolled out, and the board answers with `release` ready. */
  reconciled(release: string): Promise<string | null>;
  /** Postgres at 0 too (offboarding; its claim is kept). */
  stopDatabase(): Promise<void>;
  /** Postgres as it was last applied, at 1 again (a node move scaled it to 0): an interrupted run's recovery reads the database. */
  startDatabase(): Promise<void>;
  /** One module service restarted: its vault files again (a value pasted since the last apply) into its Secret, then a new pod,
   * answered once that replacement rolled out; `RestartUnknown` when it did not within the rollout wait. */
  restartService(release: CoreManifest, service: string): Promise<void>;
  /** Throws unless this host runs `release`'s own `aidenhq` image: checked before anything changes. */
  checkImage(release: CoreManifest): void;
  render(release: CoreManifest, gen: number, keep?: (service: string) => boolean): Promise<Rendered>;
};

export function kubeHost(o: KubeHostOpts): KubeHost {
  const { k, store } = o;
  const root = o.dataRoot ?? DATA_ROOT;
  const files = o.filesDir ?? FILES_DIR;
  const wait = o.waitMs ?? 10 * 60_000;
  const poll = o.pollMs ?? 2_000;
  const kernel = kernelUrlOf(o);

  const waitFor = (what: string, ms: number, ok: () => Promise<boolean>) => until(what, ms, ok, { every: poll, sleep });
  // Bun prints the source around a throw before its `error:` line: the reason is what a person reads.
  const reason = (text: string) => text.slice(Math.max(0, text.search(/^error: /m))).trim().slice(0, 400);
  const run = async (args: string[], what: string, x: { stdin?: string; env?: Record<string, string> } = {}) => {
    const r = await o.cli(args, x);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${reason(r.err || r.out)}`);
    return r.out;
  };
  const own = (m: CoreManifest) => {
    const want = m.images.aidenhq ?? "";
    const digest = (ref: string) => ref.slice(ref.indexOf("@sha256:"));
    if (digest(want) !== digest(o.selfImage)) throw new Error(`this host runs ${o.selfImage}, not ${m.release}'s ${want}: the platform rolls the host to the release's image first`);
  };

  const rolledOut = (d: Obj) => {
    const want = d.spec?.replicas ?? 1;
    const s = d.status ?? {};
    const fresh = (s.observedGeneration ?? 0) >= (d.metadata.generation ?? 0);
    return fresh && (s.updatedReplicas ?? 0) >= want && (s.availableReplicas ?? 0) >= want && (want > 0 || (s.replicas ?? 0) === 0);
  };
  const rollout = async (names: string[]) => {
    const stuck: string[] = [];
    await waitFor(`${names.join(", ")} to roll out`, wait, async () => {
      stuck.length = 0;
      for (const n of names) {
        const d = await k.get("deployments", n);
        if (!d || !rolledOut(d)) stuck.push(n);
      }
      return stuck.length === 0;
    }).catch(() => {
      throw new Error(`${stuck.join(", ")} did not roll out`);
    });
  };
  const scale = async (name: string, replicas: number) => {
    const d = await k.get("deployments", name);
    if (!d || d.spec?.replicas === replicas) return;
    await k.replace("deployments", { ...d, spec: { ...d.spec, replicas } });
  };
  const deployments = async () => (await k.list("deployments", RELEASE)).map((d) => d.metadata.name);

  // A one-shot pod on the person's node: its command runs to an end, and its log is the answer.
  const oneShot = async (name: string, image: string, command: string[], x: { env?: { name: string; value?: string; valueFrom?: unknown }[]; envFrom?: unknown[]; mounts?: unknown[]; volumes?: unknown[] } = {}) => {
    const pod = dnsLabel(`aidenhq-${name}`);
    await k.delete("pods", pod, { graceSeconds: 0 });
    await k.create("pods", {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: pod, labels: owned(name, "oneshot", (await store.host()).gen) },
      spec: placed({ restartPolicy: "Never", containers: [{ name, image: rewriteImage(image, o.registry), command, env: x.env ?? [], envFrom: x.envFrom ?? [], volumeMounts: x.mounts ?? [] }], volumes: x.volumes ?? [] }, o.placement),
    });
    let phase = "";
    await waitFor(`${name} to finish`, wait, async () => {
      phase = (await k.get("pods", pod))?.status?.phase ?? "Gone";
      return phase === "Succeeded" || phase === "Failed" || phase === "Gone";
    });
    let log = "";
    for await (const chunk of k.logs(pod)) log += chunk;
    await k.delete("pods", pod);
    if (phase !== "Succeeded") throw new Error(`${name} ${phase === "Gone" ? "was removed before it ended" : "failed"}: ${log.trim().slice(-400)}`);
    return log;
  };
  const pgEnv = [{ name: "PGHOST", value: "postgres" }, { name: "PGUSER", valueFrom: { secretKeyRef: { name: POSTGRES_SECRET, key: "POSTGRES_USER" } } }, { name: "PGPASSWORD", valueFrom: { secretKeyRef: { name: POSTGRES_SECRET, key: "POSTGRES_PASSWORD" } } }, { name: "PGDATABASE", valueFrom: { secretKeyRef: { name: POSTGRES_SECRET, key: "POSTGRES_DB" } } }];
  // A new pod's first connection can be refused until the cluster's network policies know its address: a database step waits for Postgres.
  const PG_ANSWERS = "for i in $(seq 30); do pg_isready -q -t 2 && break; sleep 1; done";
  const dumpsMount = { mounts: [{ name: "data", mountPath: "/dumps", subPath: "dumps" }], volumes: [{ name: "data", persistentVolumeClaim: { claimName: "data" } }] };
  const dumps = join(root, "dumps");
  const pgImage = (m: CoreManifest) => m.images.postgres ?? "";

  // The install's workspace (an adapter's container names it): kept once read, so a render before Postgres is up still has it.
  async function workspaceId(): Promise<string | undefined> {
    const known = (await store.host()).workspace;
    if (known) return known;
    const id = await o.sql("select id::text as id from core.workspaces order by created_at limit 1").then((r) => (typeof r[0]?.id === "string" ? r[0].id : undefined), () => undefined);
    if (id) await store.setHost((h) => ({ ...h, workspace: id }));
    return id;
  }

  // The release's objects for this host: the kernel reaches the updater, launcher and box listener on the host pod.
  async function render(release: CoreManifest, gen: number, keep?: (service: string) => boolean): Promise<Rendered> {
    const cfg = (await store.host()).config;
    const workspace = await workspaceId();
    const doc = planCompose(release, { mode: "gateway", domain: o.appDomain }, { launcher: true, foreignEnabled: cfg?.foreign_enabled ?? [], foreignEnv: cfg?.foreign_env ?? {}, moduleServices: cfg?.module_services ?? [], runsc: true, appsKey: existsSync(join(files, "identity", "apps.pem")), ...(workspace ? { workspace } : {}) }, HOSTED_PATHS);
    return renderServices(doc, {
      placement: o.placement,
      gen,
      registry: o.registry,
      // The gate tells apps and the canary's browser apart by NetworkPolicy here (the chart's), and reaches apps at their Service names.
      env: { gate: { GATE_POOL: "policy" }, kernel: { AIDENHQ_BOARD_ORIGIN: o.origin, AIDENHQ_UPDATER_URL: `http://host:${UPDATER_PORT}`, AIDENHQ_UPDATER_KEY_FILE: UPDATER_KEY_FILE, ...(release.images.computer ? { AIDENHQ_LAUNCHER_URL: `http://host:${LAUNCHER_PORT}`, AIDENHQ_LAUNCHER_BOX_URL: `http://host:${BOX_PORT}` } : {}) } },
      mounts: { kernel: [{ secret: HOST_KEYS_SECRET, key: "updater", path: UPDATER_KEY_FILE }] },
      read: (f) => readFileSync(join(files, f.slice(FILES_DIR.length)), "utf8"),
      ...(keep ? { keep } : {}),
    });
  }

  // Each named input the platform provides goes into the vault once: a value already there (rotated with `aidenhq secret put`) stays.
  // A Secret key cannot hold `/`, so a `__` in the key stands for it: `secrets__slack__slack_client_id` is the vault's `secrets/slack/slack_client_id`.
  // Better Auth's signing secret is made here once too: the kernel cannot start without it, and nothing else makes it.
  async function importInputs() {
    const s = await k.get("secrets", o.inputsSecret);
    const inputs = Object.entries(s?.data ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key.replaceAll("__", "/"), () => b64(value)] as const);
    for (const [name, value] of [...inputs, ["auth_secret", () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")] as const]) {
      const got = await o.cli(["secret", "get", name, "--out", "/dev/null"]);
      if (got.code === 0) continue;
      if (got.code !== 3) throw new Error(`reading the vault's ${name} failed: ${got.err.trim().slice(0, 200)}`);
      await run(["secret", "put", name], `importing ${name}`, { stdin: value() });
    }
  }

  async function seedOnce() {
    if ((await store.host()).seeded || !Object.keys(o.settings).length) return;
    await run(["settings", "seed"], "seeding the hosted settings", { stdin: JSON.stringify(o.settings) });
    await store.setHost((h) => ({ ...h, seeded: true }));
  }

  // The kernel's database login (the platform's) and its probe key (made once, never replaced).
  async function kernelEnv() {
    if (await k.get("secrets", KERNEL_ENV_SECRET)) return;
    const pg = await k.get("secrets", POSTGRES_SECRET);
    const v = (key: string) => b64(pg?.data?.[key] ?? "");
    if (!v("POSTGRES_PASSWORD")) throw new Error(`the Secret ${POSTGRES_SECRET} holds no POSTGRES_PASSWORD`);
    const url = `postgres://${encodeURIComponent(v("POSTGRES_USER") || "postgres")}:${encodeURIComponent(v("POSTGRES_PASSWORD"))}@postgres:5432/${v("POSTGRES_DB") || "aidenhq"}`;
    await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: KERNEL_ENV_SECRET, labels: { [OWNER_LABEL]: OWNER } }, type: "Opaque", stringData: { DATABASE_URL: url, AIDENHQ_PROBE_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url") } });
  }

  // Render, write, wait: `core` writes only the release's own services (the module services a quiesced run stopped stay down).
  async function applyRelease(release: CoreManifest, x: { core?: boolean; force?: boolean; only?: readonly string[] }) {
    const { gen } = await store.setHost((h) => ({ ...h, gen: h.gen + 1 }));
    const keep = (name: string) => (x.only ? x.only.includes(name) : x.core ? HOSTED.has(name) : true);
    const r = await render(release, gen, keep);
    const deps = r.deployments;
    // A module volume whose image user is not root is made and owned before its pod starts (the kubelet would make it root's).
    for (const v of volumeOwners(release, (await store.host()).config?.foreign_enabled ?? [])) {
      const dir = join(root, "volumes", dnsLabel(v.volume));
      mkdirSync(dir, { recursive: true });
      const [uid, gid] = v.owner.split(":").map(Number);
      if (process.getuid?.() === 0) chownSync(dir, uid ?? 0, gid ?? uid ?? 0);
    }
    const names = new Set(deps.map((d) => d.metadata.labels?.["aidenhq.ai/name"]));
    for (const s of r.secrets.filter((s) => names.has(s.metadata.labels?.["aidenhq.ai/name"]))) await apply(k, "secrets", s);
    for (const s of r.services.filter((s) => names.has(s.metadata.labels?.["aidenhq.ai/name"]))) await apply(k, "services", s);
    for (const d of deps) {
      await apply(k, "deployments", x.force ? annotated(d, { "aidenhq.ai/restarted": String(gen) }) : d);
    }
    for (const d of r.disabled) await store.alert(`service-disabled:${release.release}:${d.service}`, `${d.service} does not run on this host: ${d.reason}.`, "info");
    try {
      await rollout(deps.map((d) => d.metadata.name));
    } catch (e) {
      await store.setHost((h) => ({ ...h, applied: { gen, release: release.release, ok: false, why: errText(e) } }));
      throw e;
    }
    // A whole apply removes what an earlier generation rendered and this one does not.
    if (!x.core && !x.only) {
      for (const kind of ["deployments", "services", "secrets"] as const) {
        for (const obj of await k.list(kind, RELEASE)) if (obj.metadata.labels?.[GEN_LABEL] !== String(gen) && !r[kind].some((m) => m.metadata.name === obj.metadata.name)) await k.delete(kind, obj.metadata.name);
      }
    }
    await store.setHost((h) => ({ ...h, applied: { gen, release: release.release, ok: true }, paused: [] }));
  }

  const provision = async (release: CoreManifest) => {
    const plan = provisionPlan(release, (await store.host()).config?.foreign_enabled ?? []);
    mkdirSync(files, { recursive: true, mode: 0o700 });
    const flags = [...(plan.gate ? ["--gate"] : []), ...(plan.generated.length ? ["--generate", plan.generated.join(",")] : []), ...(plan.empty.length ? ["--empty", plan.empty.join(",")] : []), ...(plan.shared.length ? ["--shared", plan.shared.join(",")] : []), ...(plan.identity ? ["--identity-keys"] : []), ...plan.adapters];
    await run(["provision", ...flags], "provisioning the vault files", { env: { AIDENHQ_SECRETS: files } });
  };

  const installed = async () => {
    const has = await o.sql("select to_regclass('core_meta.migrations') is not null as has");
    if (has[0]?.has !== true) return 0;
    const rows = await o.sql(`select count(*)::int as n from core_meta.migrations where exists (select 1 from core_meta.migrations where name = '${BASELINE_MIGRATION}')`);
    return Number(rows[0]?.n ?? 0);
  };

  // One deadline covers the key's read and the kernel's answer: a stalled API server never holds the drain past it.
  const probe = async (path: string, method: "GET" | "POST", timeoutMs: number) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const expired = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    expired.catch(() => undefined);
    const key = b64((await Promise.race([k.get("secrets", KERNEL_ENV_SECRET), expired]))?.data?.AIDENHQ_PROBE_KEY ?? "");
    return fetch(new URL(path, kernel), { method, signal, headers: key ? { "x-aidenhq-probe": key } : {} });
  };

  const host: KubeHost = {
    render,
    // A platform keeps one dump (the single file below), so there is nothing older to drop.
    pruneDumps: async () => undefined,
    // Each image is pulled onto the person's node by a pod that runs nothing: a missing image fails the update before anything stops.
    async pull(images) {
      for (const ref of images) {
        const pod = dnsLabel(`aidenhq-pull-${ref.slice(ref.indexOf("@sha256:") + 8, ref.indexOf("@sha256:") + 20)}`);
        await k.delete("pods", pod, { graceSeconds: 0 });
        await k.create("pods", { apiVersion: "v1", kind: "Pod", metadata: { name: pod, labels: owned(pod, "oneshot", 0) }, spec: placed({ restartPolicy: "Never", containers: [{ name: "pull", image: rewriteImage(ref, o.registry), command: ["/aidenhq-pull-check"] }] }, o.placement) });
        let missing = "";
        await waitFor(`${ref} to be pulled`, wait, async () => {
          const st = (await k.get("pods", pod))?.status?.containerStatuses?.[0]?.state ?? {};
          const reason: string | undefined = st.waiting?.reason;
          if (reason && /ErrImagePull|ImagePullBackOff|InvalidImageName/.test(reason)) missing = reason;
          // Pulled: the container exists (it fails to start the command that is not there, or the image runs it).
          return Boolean(missing || st.terminated || st.running || (reason && /CreateContainer|RunContainer|StartError/.test(reason)));
        });
        await k.delete("pods", pod, { graceSeconds: 0 });
        if (missing) throw new Error(`pulling ${rewriteImage(ref, o.registry)} failed (${missing})`);
      }
    },
    // The kernel's probes, as on a server (`updater/wire.ts`): the probe key is in the kernel's env Secret.
    async drain(timeoutMs) {
      const r = await probe("/v1/drain", "POST", timeoutMs);
      if (r.status !== 200) throw new Error(`the kernel answered ${r.status}`);
    },
    async busy(timeoutMs) {
      const r = await probe("/v1/busy", "GET", timeoutMs).catch(() => undefined);
      return r?.status === 200 ? z.object({ busy: z.number() }).parse(await r.json()).busy : undefined;
    },
    async stop() {
      await scale("kernel", 0);
      await rollout(["kernel"]);
    },
    // Every writer gone, not only asked to go: a terminating pod still writes until its container exits. Apps stop too (they write
    // to Postgres); each keeps its wanted state, so resumeApps starts exactly the ones that ran.
    async quiesce(x = {}) {
      const all = (await deployments()).filter((n) => n !== "postgres");
      for (const n of all) await scale(n, 0);
      for (const d of await k.list("deployments", APPS)) await scale(d.metadata.name, 0);
      // Boxes, and the scripts on their volumes.
      const boxes = async () => (x.all ? [...(await k.list("pods", { [OWNER_LABEL]: OWNER, [PART_LABEL]: "box" })), ...(await k.list("pods", { [OWNER_LABEL]: OWNER, [PART_LABEL]: "volume" }))] : []);
      for (const p of await boxes()) await k.delete("pods", p.metadata.name, { graceSeconds: 10 });
      await waitFor("the stopped pods to exit", wait, async () => {
        const left = [...(await k.list("pods", RELEASE)), ...(await k.list("pods", APPS)), ...(await boxes())];
        return left.every((p) => p.metadata.labels?.[COMPONENT_LABEL] === "postgres");
      });
    },
    // Every app generation wanted up runs again, placed on this host's node (a node move left it pinned to the old one).
    async resumeApps() {
      const failed: string[] = [];
      for (const d of await k.list("deployments", APPS)) {
        if ((d.metadata.annotations?.[WANT_ANNOTATION] ?? "up") !== "up" || (d.spec?.replicas ?? 1) > 0) continue;
        const t = d.spec?.template ?? {};
        await k.replace("deployments", { ...d, spec: { ...d.spec, replicas: 1, template: { ...t, spec: placed(t.spec ?? {}, o.placement) } } }).catch((e: unknown) => void failed.push(`${d.metadata.name}: ${errText(e)}`));
      }
      return failed;
    },
    async dbReady(ms) {
      return waitFor("postgres to accept connections", ms, async () => o.sql("select 1").then(() => true, () => false)).then(() => true, () => false);
    },
    // A restore pod a killed host left behind: once it has ended it is removed (the engine's own step decides what comes next).
    async restoreEnded() {
      await waitFor("an earlier restore to end", wait, async () => {
        const p = await k.get("pods", "aidenhq-restore");
        if (p && (p.status?.phase === "Succeeded" || p.status?.phase === "Failed")) await k.delete("pods", "aidenhq-restore");
        return !p || p.status?.phase === "Succeeded" || p.status?.phase === "Failed";
      });
    },
    async heldChecks(release, force) {
      const want = (await deployments()).filter((n) => HOSTED.has(n) && n !== "kernel");
      await rollout(want);
      let last = "no answer";
      await waitFor(`the kernel to answer as the held ${release}`, 60_000, async () => {
        const r = await fetch(new URL("/ready", kernel), { signal: AbortSignal.timeout(5_000) }).then(async (x) => ({ status: x.status, body: (await x.text()).trim() }), (e: unknown) => ({ status: 0, body: String(e) }));
        last = `${r.status} ${r.body.slice(0, 120)}`;
        const s = readyState(r.status, r.body);
        return (s.state === "held" && s.prepared === release) || (force && s.state === "ready" && s.release === release);
      }).catch(() => {
        throw new Error(`the kernel did not answer as the held ${release} (last answer: ${last})`);
      });
    },
    // The verified dump beside its roles: written as .partial, decoded in full, then renamed over the good one. The roles the database
    // names are read on both sides of `pg_dump`, as on a server (`updater/host.ts`): a set that moved while it ran re-dumps.
    async dump(of, x = {}) {
      if (x.into || x.add) throw new Error("the owner's backup is made on a server, not on Kubernetes");
      const m = of ?? o.desired();
      mkdirSync(dumps, { recursive: true, mode: 0o700 });
      const script = [
        "set -e",
        PG_ANSWERS,
        `named() { psql -v ON_ERROR_STOP=1 -tAc "${ROLES_SQL.replaceAll('"', '\\"')}"; }`,
        "for attempt in 1 2 3; do",
        "  named > /dumps/keep.partial",
        `  pg_dump -Fc -Z zstd:1 -C "$PGDATABASE" > /dumps/${DUMP}.partial`,
        `  test -s /dumps/${DUMP}.partial`,
        `  pg_restore --file=/dev/null /dumps/${DUMP}.partial`,
        "  pg_dumpall --roles-only --no-comments --no-security-labels > /dumps/roles.partial",
        "  after=$(named)",
        '  if [ "$(cat /dumps/keep.partial)" = "$after" ]; then exit 0; fi',
        "done",
        'echo "the roles the database names changed while it was dumped: it is dumped again once they settle" >&2',
        "exit 1",
      ].join("\n");
      try {
        await oneShot("dump", pgImage(m), ["sh", "-c", script], { env: pgEnv, ...dumpsMount });
        const keep = new Set(z.array(z.string()).parse(JSON.parse(readFileSync(join(dumps, "keep.partial"), "utf8") || "[]")));
        writeFileSync(join(dumps, `${ROLES}.partial`), restorableRoles(readFileSync(join(dumps, "roles.partial"), "utf8"), keep), { mode: 0o600 });
        renameSync(join(dumps, `${ROLES}.partial`), join(dumps, ROLES));
        renameSync(join(dumps, `${DUMP}.partial`), join(dumps, DUMP));
      } finally {
        for (const f of ["keep.partial", "roles.partial", `${DUMP}.partial`, `${ROLES}.partial`]) rmSync(join(dumps, f), { force: true });
      }
    },
    async restoreDump(x = {}) {
      if (x.from) throw new Error("a backup from another folder is restored on a server, not on Kubernetes");
      const dump = `/dumps/${DUMP}`;
      const roles = `/dumps/${ROLES}`;
      const script = ["set -e", PG_ANSWERS, ...(x.roles !== false ? [`[ ! -f ${roles} ] || psql -v ON_ERROR_STOP=1 -q -d postgres -f ${roles}`] : []), 'dropdb --force --if-exists "$PGDATABASE"', `pg_restore -d template1 --create --exit-on-error ${dump}`].join("\n");
      await oneShot("restore", pgImage(o.desired()), ["sh", "-c", script], { env: pgEnv, ...dumpsMount });
    },
    // In one transaction on this host's own image: a host killed mid-migration leaves nothing applied.
    async migrate(image) {
      own({ ...o.desired(), images: { ...o.desired().images, aidenhq: image } });
      await run(["migrate"], "migrate");
    },
    migrationEnded: async () => undefined,
    installedSchema: installed,
    async up(release, x = {}) {
      await kernelEnv();
      await provision(release);
      await importInputs();
      await seedOnce();
      await applyRelease(release, x);
    },
    async applyConfig(release) {
      await provision(release);
      await applyRelease(release, {});
    },
    checkImage: (release) => own(release),
    async stopDatabase() {
      await scale("postgres", 0);
      await rollout(["postgres"]);
    },
    async startDatabase() {
      // As last applied (an interrupted run's own Postgres), placed on this host's node: a node move left it pinned to the old one.
      const d = await k.get("deployments", "postgres");
      if (!d) throw new Error("no postgres to start: nothing was applied yet");
      const t = d.spec?.template ?? {};
      await k.replace("deployments", { ...d, spec: { ...d.spec, replicas: 1, template: { ...t, spec: placed(t.spec ?? {}, o.placement) } } });
      await rollout(["postgres"]);
      if (!(await host.dbReady(120_000))) throw new Error("postgres did not accept connections within 120 s");
    },
    async restartService(release, service) {
      // A mounted Secret file never changes in a running pod, and the kernel's vault is not shared with it as a server's folder is.
      await provision(release);
      const r = await render(release, (await store.host()).gen, (name) => name === service);
      for (const s of r.secrets) await apply(k, "secrets", s);
      const now = await k.get("deployments", service);
      if (!now) throw new Refused(`no module service ${service}`);
      const at = new Date().toISOString();
      await apply(k, "deployments", annotated(now, { "aidenhq.ai/restarted": at }));
      // The replacement this restart asked for: a later restart's own template counts too, an earlier one's never does.
      const replaced = (d: Obj) => (d.spec?.template?.metadata?.annotations?.["aidenhq.ai/restarted"] ?? "") >= at && rolledOut(d);
      // Inside the kernel's own 60 s call to this API (lifecycle httpCall), so it hears the answer; a stalled read never holds the lock past it.
      const budget = Math.min(wait, 45_000);
      const rolled = waitFor(`${service} to roll out`, budget, async () => {
        const d = await k.get("deployments", service);
        return d !== null && replaced(d);
      }).then(() => true, () => false);
      if (!(await within(rolled, budget + poll, () => false))) throw new RestartUnknown(`restarting ${service} took over ${Math.round(budget / 1000)} s to roll out: it may have restarted, or its new pod may not start`);
    },
    async bootstrap(release) {
      await applyRelease(release, { only: ["postgres"] });
      if (!(await host.dbReady(120_000))) throw new Error("postgres did not accept connections within 120 s");
    },
    async prepared(ms) {
      await waitFor("the held kernel to report prepared", ms, () => probeReady(kernel, "prepared"));
    },
    async open(release) {
      if (release !== o.desired().release) own(o.desired());
      await run(["open", "--release", release], "open");
    },
    async ready(ms) {
      await waitFor("/ready to answer 200", ms, () => probeReady(kernel, "ready"));
    },
    async disk() {
      if (o.disk) return o.disk();
      mkdirSync(root, { recursive: true });
      const s = statfsSync(root);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    },
    directPortConflict: async () => undefined,
    dbBytes: async () => Number((await o.sql("select pg_database_size(current_database())::bigint as n"))[0]?.n ?? 0),
    missingImageBytes: async () => 0,
    images: async (release) => neededImages(release, (await store.host()).config?.foreign_enabled ?? []),
    // This host cannot run the other release's image to compare: it counts as changed, so the dump is taken.
    moduleMigrationsChanged: async () => true,
    // The platform rolls out the host's image: the release it runs names this binary.
    selfDigest: async () => o.desired().updater[archKey()],
    // There is no separate path a rollout could replace under this process: the image is the binary.
    installedDigest: async () => o.desired().updater[archKey()],
    async pause() {
      const stopped = (await deployments()).filter((n) => n !== "postgres");
      await store.setHost((h) => ({ ...h, paused: [...new Set([...h.paused, ...stopped])] }));
      await host.quiesce({ all: true });
      return stopped;
    },
    async reconciled(release) {
      const h = await store.host();
      if (!h.applied || h.applied.release !== release) return `the last apply is ${h.applied?.release ?? "none"}, not ${release}`;
      if (!h.applied.ok) return `the last apply failed: ${h.applied.why ?? "no reason"}`;
      for (const d of await k.list("deployments", RELEASE)) if (!rolledOut(d) || (d.spec?.replicas ?? 1) < 1) return `${d.metadata.name} is not rolled out`;
      const r = await fetch(new URL("/ready", kernel), { signal: AbortSignal.timeout(5_000) }).then(async (x) => ({ status: x.status, body: (await x.text()).trim() }), () => ({ status: 0, body: "" }));
      const s = readyState(r.status, r.body);
      if (s.state !== "ready" || s.release !== release) return `the board answers ${r.status} ${r.body.slice(0, 80) || "nothing"}`;
      return null;
    },
  };
  return host;
}

export { CoreManifest };
