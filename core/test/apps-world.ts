import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppSpec, AppStatus } from "../launcher/protocol.ts";
import { keptPort } from "./fakes/app-port.ts";
import { z } from "zod";
import type { AppImages, AppsPart } from "../src/apps/index.ts";
import { identityKeys } from "../src/modhost/index.ts";
import { mintAgent, signer } from "../modules/apps-platform/gate/src/identity.ts";
import { appsPart } from "../src/apps/index.ts";
import type { ReviewHook } from "../src/writes/index.ts";
import { fixtures, hostWorld } from "./modhost-world.ts";
import { eventsBase, sharedWorld } from "./shared-world.ts";
import { until } from "./until.ts";

// The apps platform's test world: its official modules folder and a deploy port that answers as the launcher does.

/** A fresh official modules folder: the test modules of `from` (the apps-run fixture's by default) beside the real apps-platform. */
export function appsOfficial(from = join(fixtures, "apps-run", "official")): string {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-"));
  cpSync(from, official, { recursive: true });
  cpSync(join(import.meta.dir, "../modules/apps-platform"), join(official, "apps-platform"), { recursive: true });
  return official;
}

/** The build a world's tests deploy with: nothing is built or kept, a commit is the sha asked or `head()`, and `image` says what a build makes; `over` changes the rest. */
export function appsImages(image: AppImages["image"], over: Partial<AppImages> = {}, head: () => string = () => "a".repeat(40)): AppImages {
  return { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? head(), image, ...over };
}

// The deploy port: records each start; an image in `bad` never answers healthy, one in `refused` is refused at start
// (the running generation stays, at its fixed address), one in `lost` starts but its answer is lost, one in `flaky` answers
// healthy to the first read after its start and not to the next. `gate.door`: what the app's identity middleware answers a
// request without a valid identity (a throw: no answer), each recorded in `doors`; `o.request` replaces the whole route.
export function appsPort(o: { request?: AppPort["request"] } = {}) {
  const starts: { name: string; gen: number; spec: AppSpec }[] = [];
  const stops: { name: string; gen: number; remove: boolean }[] = [];
  // Each image the launcher was asked to pull onto its host.
  const pulls: string[] = [];
  const doors: { name: string; gen: number }[] = [];
  const gate = { door: (_name: string, _gen: number, _path: string, _forged: boolean): number => 401 };
  const flaky = new Set<string>();
  const images = new Map<string, string>();
  const reads = new Map<string, number>();
  const bad = new Set<string>();
  // An image in `crashing` starts and exits at once, over and over: the deploy sees a crash loop, without waiting out its grace.
  const crashing = new Set<string>();
  const refused = new Set<string>();
  const lost = new Set<string>();
  const now = new Map<string, AppStatus>();
  // The launcher itself cannot answer a status read (Docker is down).
  const down = { on: false };
  const used = new Map<string, { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number }>();
  // Lines the app wrote to its log since the last read.
  const logged: string[] = [];
  const port: AppPort = keptPort({
    async start(name, gen, spec) {
      const cur = now.get(name);
      if (cur && cur.gen > gen) throw new Error(`app ${name} is at generation ${cur.gen}`);
      if (refused.has(spec.image)) throw new Error(`docker refused ${spec.image}`);
      starts.push({ name, gen, spec });
      const crash = crashing.has(spec.image);
      const s: AppStatus = { gen, state: crash ? "exited" : "running", healthy: !bad.has(spec.image) && !crash, restarts: crash ? 4 : 0, exitCode: crash ? 1 : null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      images.set(`${name}:${gen}`, spec.image);
      if (lost.has(spec.image)) throw new Error("the launcher's answer was lost");
      return s;
    },
    async pull(ref) {
      pulls.push(ref);
      return ref;
    },
    async stop(name, gen, opts) {
      stops.push({ name, gen, remove: opts?.remove === true });
      if (opts?.remove) return void now.delete(name);
      // As the launcher: a stopped generation reads as exited, so a second look finds nothing running to stop.
      const s = now.get(name);
      if (s?.gen === gen) now.set(name, { ...s, state: "exited", healthy: false, ...(s.services ? { services: s.services.map((x) => ({ ...x, state: "exited" as const })) } : {}) });
    },
    async status(name) {
      if (down.on) throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
      const s = now.get(name);
      const at = `${name}:${s?.gen}`;
      if (!s || !flaky.has(images.get(at) ?? "")) return s ?? null;
      reads.set(at, (reads.get(at) ?? 0) + 1);
      return { ...s, healthy: (reads.get(at) ?? 0) < 2 };
    },
    async logs(name, o) {
      return [[`${name} log`, o?.service, o?.tail].filter(Boolean).join(" "), ...logged].join("\n");
    },
    async stats() {
      return Object.fromEntries(used);
    },
    ...(o.request ? { request: o.request } : {}),
  }, now, {
    answer: (name, gen, path, forged) => {
      doors.push({ name, gen });
      return gate.door(name, gen, path, forged);
    },
    // A kept generation whose image crashes crashes again when restored.
    restoreAs: (name, gen) => (crashing.has(starts.find((x) => x.name === name && x.gen === gen)?.spec.image ?? "") ? { state: "exited", healthy: false, restarts: 4, exitCode: 1 } : {}),
  });
  // The launcher as it held the world when `keep()` was called (empty until then): what `reset()` puts back.
  const kept = { now: new Map<string, AppStatus>(), images: new Map<string, string>() };
  const keep = () => {
    for (const [k, v] of now) kept.now.set(k, v);
    for (const [k, v] of images) kept.images.set(k, v);
  };
  const reset = () => {
    for (const x of [starts, stops, doors, pulls]) x.length = 0;
    for (const x of [bad, crashing, refused, lost, flaky, now, images, reads, used]) x.clear();
    for (const [k, v] of kept.now) now.set(k, v);
    for (const [k, v] of kept.images) images.set(k, v);
    gate.door = () => 401;
    logged.length = 0;
    down.on = false;
  };
  return { port, starts, stops, pulls, doors, gate, bad, crashing, refused, lost, flaky, now, down, used, logged, keep, reset };
}

// The run world: the real apps-platform module deploys, restarts and rolls back a local module's app on the deploy port, with its
// spec assembled by the kernel from the app's declaration and the vault.

export const RUN = join(fixtures, "apps-run");
// The deploys a watch on a build has filed (`waited`), once `n` of them have ended: each is filed in the background, whatever the engine holds.
export const waitedDeploys = (a: { q: (sql: string, params?: unknown[]) => Promise<{ state: unknown }[]> }, n: number, since: Date) =>
  until(`${n} deploys filed by a build watch have ended`, async () => {
    const rows = await a.q("select state from core.writes where connection = 'apps' and tool = 'app_deploy' and args->>'waited' = 'true' and created_at > $1", [since]);
    return rows.length >= n && rows.every((r) => r.state !== "intent" && r.state !== "sending") ? true : undefined;
  }, 30_000);
// Writes filed in the background (a build watch's deploy, the pass's) that have not ended yet.
const filing = (a: { backgroundFilings(): Promise<void> }) => a.backgroundFilings();
// The build watch's poll in these worlds.
export const WATCH_MS = 100;
export const digest = (n: number) => `example.test/dash@sha256:${String(n).repeat(64).slice(0, 64)}`;

// The fakes' branch head: a push moves it (as the code host's branch moves before it announces the move).
export const branch = { head: "a".repeat(40) };

type RunOpts = { launcher?: boolean; images?: AppImages; review?: ReviewHook };
// What the tests of a world hand it, read by the fakes it was built with (its first boot is the only one).
type Use = { images: AppImages; review: ReviewHook | undefined };

// The default build: each image the next digest, at the branch's head.
function defaultImages(): AppImages {
  let built = 0;
  return runImages(async (_app, sha) => ({ image: digest(++built), sha: sha ?? branch.head }));
}
/** A run test's build: `appsImages` at the branch's head. */
export const runImages = (image: AppImages["image"], over: Partial<AppImages> = {}) => appsImages(image, over, () => branch.head);

export async function makeRunWorld(o: { launcher?: boolean; thirdParty?: string[]; local?: string }) {
  branch.head = "a".repeat(40);
  const use: Use = { images: defaultImages(), review: undefined };
  const official = appsOfficial();
  const dataDir = mkdtempSync(join(tmpdir(), "ahq-apps-data-"));
  const fake = appsPort();
  // The world's one AppImages port, which answers as the images the running test chose.
  const images: AppImages = {
    state: (...a) => use.images.state(...a),
    keep: (...a) => use.images.keep(...a),
    commit: (...a) => use.images.commit(...a),
    image: (...a) => use.images.image(...a),
    get change() {
      return use.images.change?.bind(use.images);
    },
    get noAutoRollback() {
      return use.images.noAutoRollback?.bind(use.images);
    },
  } as AppImages;
  // With none chosen, the reviewer answers as the kernel's own default does when none is wired in.
  const review: ReviewHook = (...a) => (use.review ?? (async () => ({ decision: "escalate" as const, reason: "no reviewer is wired in this build" })))(...a);
  // The writes the kernel files for the platform in the background, until they end.
  const filings = new Set<Promise<unknown>>();
  const onFiling = (p: Promise<unknown>) => {
    const ended = p.then(() => undefined, () => undefined).finally(() => filings.delete(ended));
    filings.add(ended);
  };
  const w = await hostWorld({ review, livenessMs: 30_000, dirs: { official, local: o.local ?? join(RUN, "local"), ...(o.thirdParty ? { thirdParty: o.thirdParty } : {}) }, ...(o.launcher === false ? {} : { parts: { apps: appsPart }, apps: { port: fake.port, door: gateFor(fake.port, () => w.vault.vault), images, dataDir, toolsUrl: "http://gate:3130/apps/v1", watchMs: WATCH_MS, restoredLookMs: 500, onFiling } }) });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
  // The scheduler's own minute tick would land at a wall-clock minute inside a test and re-arm what it waits on: `tick()` is the only tick here.
  await w.db.owner.pool.query("update core.module_ticks set next_at = now() + interval '1 day'");
  let n = 0;
  // The app builder's own write, through its grants, the write record and the executor, as any module write.
  const write = async (tool: string, args: Record<string, unknown>, as = { module: "apps-platform", agent: "app-maintainer" }) => {
    const r = await w.core.writes.moduleWrite(w.ws, { ...as, authority: "external", key: `t${n++}`, connection: "apps", tool, args });
    // A refusal the module documents as changing nothing is a failed write, in the module's words.
    if (r.kind === "failed") return { ok: false, error: r.error };
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  const read = async (tool: string, args: Record<string, unknown>, as = { module: "apps-platform", agent: "app-maintainer" }) => {
    const r = await w.host.readAs(as, { connection: "apps", tool, args }, "external");
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  // The platform's minute tick, as the scheduler delivers it: the effects it files.
  const tick = async () => {
    const r = await w.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `tick-${n++}`, kind: "apps-platform.tick", body: { name: "previews" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(`tick: ${JSON.stringify(r)}`);
    return r.value as { kind: string; connection: string; tool: string; args: Record<string, unknown> }[];
  };
  // Each test starts from the setup's state: its own images and review, the launcher as it began, and no run left waiting from an earlier test.
  const autonomy0 = JSON.stringify(w.core.view.get(w.ws, "autonomy"));
  const reset = async () => {
    branch.head = "a".repeat(40);
    use.images = defaultImages();
    use.review = undefined;
    fake.reset();
    rmSync(join(dataDir, "held-apps.json"), { force: true });
    w.bodies.clear();
    await w.db.owner.pool.query("update core.modules set enabled = true where workspace_id = $1 and name in ('dash', 'pad')", [w.ws]);
    w.vault.put("apps/dash/DASH_SALT", "salt-value");
    await w.db.owner.pool.query("delete from core.settings where workspace_id = $1 and key = 'autonomy'", [w.ws]);
    await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
    await until("the autonomy setting is back to its default", async () => JSON.stringify(w.core.view.get(w.ws, "autonomy")) === autonomy0);
  };
  const events = (kind: string) => w.q("select * from events.log where kind = $1 and position > $2 order by position", [kind, eventsBase(self)]);
  const backgroundFilings = async () => {
    while (filings.size) await Promise.all([...filings]);
  };
  const self = { ...w, fake, dataDir, write, read, tick, events, reset, use, backgroundFilings };
  return self;
}
// No run left waiting from an earlier test.
const settle = async (w: RunWorld) => {
  await filing(w);
  const open = await w.q("select task_id, task_name, state from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')");
  for (const r of open) await w.core.store.tx((tx) => w.core.engine.cancel(tx, String(r.task_id)));
};
type RunWorld = Awaited<ReturnType<typeof makeRunWorld>>;

/** The file's run worlds (call it once at the top level): `runWorld(opts)` is the shared one, `launcher: false` an install with no deploy port. */
export function appsRunWorlds() {
  const worlds = {
    plain: sharedWorld(() => makeRunWorld({}), (w) => w.reset(), { settle }),
    bare: sharedWorld(() => makeRunWorld({ launcher: false }), (w) => w.reset(), { single: true, settle }),
  };
  async function runWorld(o: RunOpts = {}) {
    const w = await (o.launcher === false ? worlds.bare : worlds.plain)();
    if (o.images) w.use.images = o.images;
    if (o.review) w.use.review = o.review;
    return w;
  }
  return runWorld;
}

/** The health tick as the scheduler delivers it (a fixed `position` is a delivery again): what the look says the module owes, none of it run. */
export async function healthLook(a: RunWorld, position = `look-${++looks}`) {
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  if (!("ok" in r)) throw new Error(JSON.stringify(r));
  return z.array(z.object({ kind: z.string(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional() }).loose()).parse(r.value);
}
let looks = 0;

// The reconcile pass and the post-deploy watch ride the health tick: the look's calls are filed as the module's own writes, as
// here; the pass's deploys, rollbacks and raises the kernel files itself in the background (`apps.file`), awaited here.
export async function healthTicks(a: RunWorld) {
  let n = 1000;
  const seen = new Set<string>();
  // Only the pass files these: a deploy carrying a token, a rollback, a raise of a build that never ran.
  const filings = () =>
    a.q(
      `select id, tool, args, state from core.writes where workspace_id = $1 and connection = 'apps'
         and (args ? 'auto' or tool = 'app_rollback' or (tool = 'app_incident' and args->>'kind' = 'build_failed')) order by created_at`,
      [a.ws],
    );
  return async () => {
    for (const w of await filings()) seen.add(String(w.id));
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const calls = z.array(z.object({ kind: z.string(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional() }).loose()).parse(r.value).filter((c) => c.kind === "call");
    for (const c of calls) await a.write(c.tool ?? "", c.args ?? {});
    // The background filings: each is started before the module's call returns, so waiting for the ones under way is all there is.
    await a.backgroundFilings();
    const rows = (await filings()).filter((w) => !seen.has(String(w.id)));
    for (const w of rows) seen.add(String(w.id));
    // The pass's ask token is its own secret: shown here only as present.
    // A look's note that the Apps page should read again is not the pass's work.
    const work = calls.filter((c) => c.args?.kind !== "changed");
    return [...work.map((c) => ({ tool: c.tool, args: c.args })), ...rows.map((w) => ({ tool: String(w.tool), args: w.args as Record<string, unknown> }))].map((c) =>
      c.tool === "app_deploy" && typeof c.args?.auto === "string" ? { ...c, args: { ...c.args, auto: "token" } } : c,
    );
  };
}
// A handler's returned `apps-platform.due` is the ask for the work pass: it reaches `on_previews`, which reconciles and files the deploys.
export const workPass = async (a: RunWorld, r: { ok?: unknown; value?: unknown }): Promise<unknown[]> => {
  const emits = (Array.isArray(r.value) ? r.value : []).filter((e): e is { position: string; kind: string } => typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "emit");
  for (const e of emits) await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `due-${e.position}-${Math.random()}`, kind: "apps-platform.due", body: null }] }, 30_000);
  return emits;
};
// A push records the ask and wakes the work pass one event later: that pass files the deploys owed (no wait for the minute's tick).
export const pushed = async (a: RunWorld, position: number, sha: string, ref = "refs/heads/main") => {
  if (ref === "refs/heads/main") branch.head = sha;
  const ids = async () => (await a.q("select id from core.writes where workspace_id = $1 and connection = 'apps' and args ? 'auto'", [a.ws])).map((w) => String(w.id));
  const before = new Set(await ids());
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: String(position), kind: "push", body: { resource: "Example-Org/Dash", data: { ref, before: "0".repeat(40), after: sha } } }] }, 30_000);
  if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
  await workPass(a, r);
  await a.backgroundFilings();
  return (await ids()).filter((id) => !before.has(id)).map(() => ({ tool: "app_deploy", args: { name: "dash", auto: "token" } }));
};
// The kernel incidents the platform raised (lane H's marked tasks), oldest first.
export const raised = (a: RunWorld) =>
  a.q(
    `select t.title, t.status, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
     where t.workspace_id = $1 and m.marker like 'incident:apps-platform|%' order by t.number`,
    [a.ws],
  ).then((rs) => rs.map((r) => ({ title: String(r.title), status: String(r.status), body: String(r.body) })));
// A look's own note that the Apps page should read again (`app_incident` kind changed) is not what a test of the pass counts.
export const work = (c: { args?: Record<string, unknown> | undefined }) => c.args?.kind !== "changed";
export const mod = (a: RunWorld, sql: string, params: unknown[] = []) => a.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"'), params).then((r) => r.rows);

/**
 * The gate's pass door for a world without a gate process: the agent's token signed with the vault's apps key by the gate's own
 * mintAgent, sent on the fake launcher's request route to the generation running now, and scrubbed from the answer, as the gate does.
 */
type AppDoor = NonNullable<NonNullable<Parameters<AppsPart["start"]>[0]["apps"]>["door"]>;
export function gateFor(port: AppPort, vault: () => { get(name: string): string | undefined; put(name: string, value: string): unknown }): AppDoor {
  return async (app, _address, as, req, o) => {
    if (!port.request) throw new Error("this fake launcher has no request route");
    identityKeys(vault());
    const token = await mintAgent(signer(vault().get("identity/apps.pem") ?? ""), app, as);
    const hide = (v: string) => v.replaceAll(token, "***");
    const r = await port.request(app, (await port.status(app))?.gen ?? 0, { ...req, headers: { ...req.headers, "x-aidenhq-identity": token } }, o);
    return { ...r, body: hide(r.body), headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, Array.isArray(v) ? v.map(hide) : hide(v)])) };
  };
}
