import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AppSpec, type AppStatus } from "../../launcher/protocol.ts";
import { HostRefused, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { confinement, Decl, DEFAULT_GRACE_S, healthHost, healthOf, limitsOf, runOf, START_WINDOW_MS, type AppsHost } from "./apps.ts";
import type { ComposeRun } from "./app-compose.ts";
import { BuildFailed } from "./app-images.ts";

// Pull request previews (ported from legacy apps-mcp previews.ts): an open PR on a shared app's repository runs at its head
// as `<app>-pr-<n>` (a name no declared app may take), at https://pr-<n>.<the app's host> through the gate with the app's own
// access. The apps platform says which previews should run (it follows the code host's PR events); the kernel runs, routes and
// removes each here, in the background, so a build never holds a tool call or a production deploy. PR heads are unmerged code,
// so a preview gets:
//   - its own empty schema and login (database: warehouse), reading the parent's sources, never the parent's data; both
//     dropped with the preview;
//   - a random placeholder for every other declared secret, never the parent's value;
//   - no calls (no app credential, no tools address), no agent API (the gate routes people only), and never stateful;
//   - the parent's limits.
// An app gets previews when the owner turned them on (`app_previews`), it is shared at a host of its own, and its code is in
// a repository of the instance's agents orgs that the change feed watches (`github_repos`). A failed preview only says so on its PR: nothing waits on one.

/** The preview of `app`'s pull request `pr`. */
const previewName = (app: string, pr: number): string => `${app}-pr-${pr}`;
/** Where people open it: a host under its parent's (the gate derives it back the same way). */
const previewHost = (host: string, pr: number): string => `pr-${pr}.${host}`;
// The launcher's longest app name.
const NAME_MAX = 40;
const POLL_MS = 2_000;
// A preview waits out its whole build (the launcher's own limit is 30 minutes) before it starts.
const BUILD_WAIT_MS = 35 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
// The apps platform's identity gate on a new generation: its probes (75 s) and a renderer slot.
const GATE_MS = 120_000;

const Row = z.object({ name: z.string(), app: z.string(), pr: z.number(), sha: z.string(), state: z.enum(["deploying", "healthy", "failed", "unknown", "removing"]), reason: z.string().nullable(), gen: z.number(), secrets: z.record(z.string(), z.string()) });
type Row = z.infer<typeof Row>;
type Parent = { app: string; repo: string; branch: string; host: string; decl: Decl };

const Gate = z.object({ ok: z.boolean(), why: z.string().optional(), fault: z.literal(true).optional() });
/** The identity gate couldn't be checked (a platform fault): the preview stops, and the same head is tried again. */
class GateFault extends Error {}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

/** What the preview runs: its parent's declaration with the overrides above (the one place they are made). */
function previewSpec(decl: Decl, o: { image: string; name: string; url: string; secrets: Record<string, string>; startBy: number; run?: ComposeRun | undefined }): AppSpec {
  // Isolated as its parent is (previews are never a third-party module's), without its capabilities: unmerged code gets none.
  const { untrusted } = confinement(decl, undefined);
  return AppSpec.parse({ image: o.image, ...healthOf(decl, o.run), limits: limitsOf(decl), stateful: false, secrets: o.secrets, startBy: o.startBy, ...(untrusted ? { untrusted } : {}), ...runOf(o.run, { AIDENHQ_APP: o.name, AIDENHQ_APP_URL: o.url }) });
}

export function bindPreviewHostFns(host: ModuleHost, d: AppsHost): void {
  const declared = (m: LoadedModule) => m.manifest.apps_host === true;
  const add = <S extends z.ZodType>(name: string, args: S, run: (a: z.infer<S>) => Promise<unknown>) => host.registerHostFn(name, args, (_call, a) => run(args.parse(a)), declared);
  const q = d.store.pool;
  host.registerOpNamespace("preview", z.literal("check"));

  // The apps that get previews now, each with where its code lives and its shared host (never a third-party module's: its
  // code builds nowhere on this server).
  const parents = async (only?: string): Promise<Parent[]> => {
    if (d.setting?.("app_previews") !== true) return [];
    const orgs = new Set((d.agentsOrgs?.() ?? []).map((o) => o.toLowerCase()));
    // Only a repository the change feed watches: its PR events are how previews follow it.
    const watched = new Set(z.array(z.string()).catch([]).parse(d.setting?.("github_repos")).map((r) => r.toLowerCase()));
    const { rows } = await q.query(
      `select a.name, a.decl, x.host from core.apps a
         join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled and m.tier <> 'third-party'
         join core.app_access x on x.workspace_id = a.workspace_id and x.app = a.name and x.host is not null
       where a.workspace_id = $1 and a.enabled and ($2::text is null or a.name = $2) order by a.name`,
      [d.ws, only ?? null],
    );
    return rows.flatMap((r) => {
      const decl = Decl.safeParse(r.decl);
      const repo = decl.success ? (decl.data.own_repo ?? decl.data.repo) : undefined;
      if (!decl.success || !repo || !orgs.has(repo.split("/")[0]?.toLowerCase() ?? "") || !watched.has(repo.toLowerCase())) return [];
      return [{ app: String(r.name), repo, branch: decl.data.branch ?? "main", host: String(r.host), decl: decl.data }];
    });
  };
  const rowOf = async (name: string): Promise<Row | undefined> => {
    const r = (await q.query("select name, app, pr, sha, state, reason, gen, secrets from core.app_previews where workspace_id = $1 and name = $2", [d.ws, name])).rows[0];
    return r ? Row.parse(r) : undefined;
  };

  // One worker per preview: a push while one builds is picked up when it ends, and a removal waits for it.
  const running = new Map<string, Promise<void>>();
  const kick = (name: string) => {
    if (running.has(name)) return;
    const work = (async () => {
      for (;;) {
        const row = await rowOf(name);
        if (row?.state === "removing") return teardown(row);
        if (row?.state !== "deploying") return;
        await deploy(row);
      }
    })()
      .catch((e: unknown) => console.error(`apps: preview ${name} failed`, e))
      .finally(() => running.delete(name));
    running.set(name, work);
  };

  // The outcome lands only while the row still asks for this head: a newer push or a removal goes round again.
  const settle = (row: Row, set: { state: "healthy" | "failed" | "unknown"; reason?: string; address?: string }) =>
    q.query("update core.app_previews set state = $4, reason = $5, address = $6, updated_at = now() where workspace_id = $1 and name = $2 and sha = $3 and state = 'deploying'", [d.ws, row.name, row.sha, set.state, set.reason ?? null, set.address ?? null]);

  // A preview is served too: before it is routed, the apps platform's identity gate (legacy apps-mcp deploy.ts preview()) at
  // the generation's own address. An answer that isn't a verdict fails closed, as a fault.
  const identityGate = async (name: string, gen: number): Promise<z.infer<typeof Gate>> => {
    const m = [...host.registry.modules.values()].find((x) => x.manifest.apps_host === true);
    if (!m) return { ok: false, fault: true, why: "not checked: no apps platform is loaded" };
    const r = await host.workers.invoke(m.name, "preview:check", { name, gen }, GATE_MS, { by: { module: m.name, agent: "deploy-check" } });
    const v = "ok" in r ? Gate.safeParse(r.value) : undefined;
    return v?.success ? v.data : { ok: false, fault: true, why: `not checked: ${"error" in r ? r.why : "the apps platform gave no verdict"}` };
  };

  async function deploy(row: Row): Promise<void> {
    let started = 0;
    try {
      const parent = (await parents(row.app))[0];
      if (!parent) throw new HostRefused(`app ${row.app} no longer gets previews`);
      if (!d.images) throw new HostRefused("this install builds no app images (no computers launcher)");
      // The PR's head as the code host names it now, built as the app is (the whole build is waited for here).
      const { untrusted } = confinement(parent.decl, undefined);
      const built = await d.images.image({ name: row.name, repo: parent.repo, ...(parent.decl.path ? { path: parent.decl.path } : {}), ...(parent.decl.compose ? { compose: parent.decl.compose } : {}), branch: parent.decl.branch ?? "main", pr: row.pr, ...(untrusted ? { untrusted } : {}), ...healthHost(parent.decl) }, row.sha, { waitMs: BUILD_WAIT_MS });
      if ("building" in built) throw new HostRefused(`its image was still building after ${BUILD_WAIT_MS / 60_000} minutes`);
      const { image, run } = built;
      // A long build: a newer push or a removal since leaves this head unstarted (the next pass takes the row as it is now).
      const still = await rowOf(row.name);
      if (still?.sha !== row.sha || still.state !== "deploying") return;
      const gen = row.gen + 1;
      // Every declared secret but the database URLs (the preview's own login is those) gets a placeholder, kept across pushes.
      const secrets: Record<string, string> = {};
      for (const key of parent.decl.secrets ?? []) if (!(parent.decl.database && key.endsWith("DATABASE_URL"))) secrets[key] = row.secrets[key] ?? randomBytes(24).toString("hex");
      await q.query("update core.app_previews set gen = $3, secrets = $4 where workspace_id = $1 and name = $2", [d.ws, row.name, gen, JSON.stringify(secrets)]);
      const all = { ...secrets };
      if (parent.decl.database) {
        await host.apps.previewDb(row.name, row.app);
        const url = `postgres://${encodeURIComponent(await host.apps.login(row.name))}:${encodeURIComponent(await host.apps.password(row.name))}@postgres:5432/${encodeURIComponent(d.database)}`;
        for (const key of parent.decl.secrets ?? []) if (key.endsWith("DATABASE_URL")) all[key] = url;
        all.DATABASE_URL = url;
      }
      if (d.identityKeys) all.AIDENHQ_IDENTITY_KEYS = await d.identityKeys();
      const spec = previewSpec(parent.decl, { image, name: row.name, url: `https://${previewHost(parent.host, row.pr)}`, secrets: all, startBy: Date.now() + START_WINDOW_MS, run });
      // The generation it replaces is unrouted first: the new one is reached by nobody before its identity gate.
      await q.query("update core.app_previews set address = null where workspace_id = $1 and name = $2", [d.ws, row.name]);
      started = gen;
      const first = await d.port.start(row.name, gen, spec);
      const liveness = !parent.decl.health?.url;
      const graceS = parent.decl.health?.grace_sec ?? DEFAULT_GRACE_S;
      const deadline = Date.now() + graceS * 1000;
      // Judged as a deploy is: by its health path, or (no health.url) by staying up without a restart through the grace.
      const proven = (s: AppStatus | null) => s?.gen === gen && (liveness ? s.state === "running" && s.restarts === first.restarts && Date.now() >= deadline : s.healthy);
      let s: AppStatus | null = first;
      while (!proven(s) && !(s?.gen === gen && s.state === "exited" && s.restarts > 3) && Date.now() < deadline) {
        await Bun.sleep(Math.min(POLL_MS, Math.max(deadline - Date.now(), 0) + 10));
        // ignore: a status read that fails mid-wait counts as not yet proven; the deadline decides.
        s = await d.port.status(row.name).catch(() => null);
      }
      if (!proven(s) || !s?.address) throw new HostRefused(`it wasn't healthy after ${graceS}s (${s ? `${s.state}, restarts ${s.restarts}${s.oom ? ", out of memory" : ""}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}` : "no container"})`);
      const gate = await identityGate(row.name, gen);
      if (!gate.ok) throw gate.fault ? new GateFault(gate.why) : new HostRefused(gate.why ?? "its identity couldn't be confirmed");
      // Routed only as checked: the same generation, still up (and healthy, by its health path) at the address probed.
      const now = await d.port.status(row.name).catch((e: unknown) => {
        throw new GateFault(`not checked: the launcher's status couldn't be read (${message(e)})`);
      });
      if (now?.gen !== gen || now.state !== "running" || now.address !== s.address || !(liveness || now.healthy)) throw new HostRefused("it stopped running healthy before it was routed");
      await settle(row, { state: "healthy", address: s.address });
      // The preview's earlier heads' images go; this one stays while it serves.
      await d.images.keep(row.name, [image]).catch((e: unknown) => console.error(`apps: removing preview ${row.name}'s old images failed`, e));
    } catch (e) {
      // A preview that didn't come up stops (its data kept until it is removed); nothing else waits on it.
      if (started) await d.port.stop(row.name, started).catch((err: unknown) => console.error(`apps: stopping preview ${row.name} failed`, err));
      // A build's own output stays off the pull request: the note says only that the head didn't build.
      // A gate fault is not the head's: `unknown`, so the next pass tries the same head again (a `failed` head waits for a push).
      if (e instanceof GateFault) return void (await settle(row, { state: "unknown", reason: e.message }));
      await settle(row, { state: "failed", reason: e instanceof BuildFailed ? "its image didn't build at this head" : e instanceof HostRefused ? e.message : `it couldn't be built or started (${message(e)})` });
    }
  }

  // Everything it had goes (container, network, volumes, schema and login), its row last, so a failure is tried again.
  async function teardown(row: Row): Promise<void> {
    await d.port.stop(row.name, Math.max(row.gen, 1), { remove: true });
    await host.apps.dropPreviewDb(row.name);
    await q.query("delete from core.app_previews where workspace_id = $1 and name = $2 and state = 'removing'", [d.ws, row.name]);
  }

  const Pr = z.strictObject({ app: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/), pr: z.number().int().positive() });
  // The apps that get previews: where their PRs come from (repository and deploy branch) and their shared host.
  add("apps.previewable", z.strictObject({}), async () => ({ apps: (await parents()).map(({ app, repo, branch, host: h }) => ({ app, repo, branch, host: h })) }));
  // The preview of one PR at its head, started in the background; the same head again changes nothing (a failed head waits
  // for the next push; an `unknown` one goes again). Answers its state.
  add("apps.preview_put", Pr.extend({ sha: z.string().regex(SHA) }), async (a) => {
    if (!(await parents(a.app)).length) throw new HostRefused(`app ${a.app} gets no previews: it must be shared, its code in a watched agents org repository, and previews on`);
    const name = previewName(a.app, a.pr);
    if (name.length > NAME_MAX) throw new HostRefused(`${name} is longer than ${NAME_MAX} characters: this PR gets no preview`);
    const { rows } = await q.query(
      `insert into core.app_previews (workspace_id, name, app, pr, sha, state) values ($1, $2, $3, $4, $5, 'deploying')
       on conflict (workspace_id, name) do update set sha = excluded.sha, state = 'deploying', reason = null, updated_at = now()
         where core.app_previews.state <> 'removing' and (core.app_previews.sha <> excluded.sha or core.app_previews.state = 'unknown')
       returning state`,
      [d.ws, name, a.app, a.pr, a.sha],
    );
    kick(name);
    return { name, state: rows[0] ? String(rows[0].state) : ((await rowOf(name))?.state ?? "removing") };
  });
  // The preview goes, with everything it had, in the background.
  add("apps.preview_remove", Pr, async (a) => {
    const name = previewName(a.app, a.pr);
    await q.query("update core.app_previews set state = 'removing', updated_at = now() where workspace_id = $1 and name = $2", [d.ws, name]);
    kick(name);
    return { name };
  });
  // Every preview with its state and address; one this kernel isn't working on (it restarted) is picked up again.
  add("apps.previews", z.strictObject({}), async () => {
    const { rows } = await q.query(
      `select p.name, p.app, p.pr, p.sha, p.state, p.reason, x.host from core.app_previews p
         left join core.app_access x on x.workspace_id = p.workspace_id and x.app = p.app
       where p.workspace_id = $1 order by p.app, p.pr`,
      [d.ws],
    );
    return {
      previews: rows.map((r) => {
        const name = String(r.name);
        if (r.state === "deploying" || r.state === "removing") kick(name);
        return { name, app: String(r.app), pr: Number(r.pr), sha: String(r.sha), state: String(r.state), ...(r.reason ? { reason: String(r.reason) } : {}), ...(r.host ? { url: `https://${previewHost(String(r.host), Number(r.pr))}` } : {}) };
      }),
    };
  });
}
