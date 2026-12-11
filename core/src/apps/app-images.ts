import { createHash } from "node:crypto";
import { z } from "zod";
import { AppBuildOptions, AppBuildView, appImageTag, CONTEXT_MAX } from "../../launcher/protocol.ts";
import { type ComposePart, type ComposeRun, parseCompose } from "./app-compose.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused } from "../modhost/index.ts";
import type { GitCache } from "../sandbox/index.ts";

// Where an app's image comes from (legacy apps-mcp's checkout and `compose up --build`): the app's folder at one commit of
// its repository, built by the launcher on the host daemon's BuildKit (core/launcher/appbuild.ts). A deploy takes its
// branch's head or a commit on that branch; a preview its pull request's head as the code host names it now. The image is
// the build's local id (`sha256:…`), which the deploy pins.

// `untrusted`: the app runs only under gVisor, so it may build from any repository (legacy checkOrg). `compose`: its compose
// file's name in the folder (legacy's registry default, compose.yaml).
// `thirdParty`: a third-party module's app, which builds nothing here: it deploys digest-pinned images only (ADR 0023).
// `healthHost`: the host its health.url names (the main service of a compose file that publishes no port).
export type AppSource = { name: string; repo?: string; path?: string; branch?: string; pr?: number; untrusted?: boolean; thirdParty?: boolean; compose?: string; healthHost?: string };
// `image`: the main service's. `run`: the compose file's settings for every service (the others' images, built or pulled and
// pinned, among them), resolved at the commit and kept with the generation.
export type AppImage = { image: string; sha: string; run?: ComposeRun };
export type Building = { building: true; sha: string };
type BuildState = { state: z.infer<typeof AppBuildView>["state"] };
export type AppImages = {
  // Waits up to `waitMs` (default 0) for the build; still running then, `building` (it carries on, and a later call joins it).
  // An earlier build of the commit that failed is built again, unless `retry` is false (then its failure is the answer).
  image(app: AppSource, sha?: string, o?: { waitMs?: number; retry?: boolean }): Promise<AppImage | Building>;
  // The full commit `image` would build, checked the same way, building nothing.
  commit(app: AppSource, sha?: string): Promise<string>;
  // What deploying `sha` changes against the commit that runs now (`from`; none: the whole folder): the diff of the app's own folder as
  // text, cut past 60,000 characters (`truncated`; also when the diff could not be read), and the commit's subject line.
  change?(app: AppSource, from: string | undefined, sha: string): Promise<{ diff: string; truncated: boolean; subject: string }>;
  // Whether the commit's message carries a `No-Auto-Rollback:` trailer (a security fix): the post-deploy watch only raises it.
  noAutoRollback?(app: AppSource, sha: string): Promise<boolean>;
  // The build of `sha` as it stands, without starting one.
  state(app: AppSource, sha: string): Promise<BuildState>;
  // Removes the app's built images but `keep` (Docker keeps one a container still uses).
  keep(name: string, keep: string[]): Promise<void>;
  // `ref` pinned by its registry digest and on the launcher's host, waited for up to `waitMs` (default: to the end); still
  // downloading then, undefined (it carries on, and a later call joins it).
  pull(ref: string, o?: { waitMs?: number }): Promise<string | undefined>;
};

const POLL_MS = 2_000;

/** A build that ran and failed: the commit's own (its log, the repo's output, is data). */
export class BuildFailed extends HostRefused {
  /** A step of the build exited non-zero: the same commit fails the same way again. */
  readonly deterministic: boolean;
  constructor(message: string, deterministic = false) {
    super(message);
    this.deterministic = deterministic;
  }
}
const SHORT = /^[0-9a-f]{7,40}$/;
// The manifest's own rule (sdk App.path): relative, no `..`; any other name git holds is the repo's own.
const inside = (p: string) => !p.startsWith("/") && !p.split(/[\\/]/).includes("..") && !/[\0\n\r]/.test(p);

/** The launcher's app builds over HTTP. */
export function launcherBuilds(o: { url: string; key(): string; fetchImpl?: typeof fetch }) {
  const base = o.url.replace(/\/$/, "");
  const call = async (method: string, path: string, body?: BodyInit, timeoutMs = 60_000) => {
    const res = await (o.fetchImpl ?? fetch)(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${o.key()}`, ...(body ? { "content-type": "application/x-tar" } : {}) },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`launcher: ${method} ${path.split("?")[0]} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
  return {
    status: async (app: string, id: string) => AppBuildView.parse(await call("GET", `/app-builds/${id}?app=${app}`)),
    // The upload may be large: as long as the launcher's own cap allows.
    start: async (app: string, id: string, tar: Blob, o: AppBuildOptions) => {
      const q = new URLSearchParams({ app, ...(o.dockerfile ? { dockerfile: o.dockerfile } : {}), ...(o.target ? { target: o.target } : {}) });
      for (const [k, v] of Object.entries(o.args)) q.append("arg", `${k}=${v}`);
      return AppBuildView.parse(await call("PUT", `/app-builds/${id}?${q}`, tar, 30 * 60_000));
    },
    prune: async (app: string, keep: string[]) => void (await call("DELETE", `/app-images/${app}?${keep.map((k) => `keep=${encodeURIComponent(k)}`).join("&")}`)),
    // An image a compose service pulls, pinned by its registry digest (a pull may take a while: legacy's own bound).
    pull: async (ref: string) => z.object({ image: z.string() }).parse(await (o.fetchImpl ?? fetch)(`${base}/app-pulls`, { method: "POST", headers: { authorization: `Bearer ${o.key()}`, "content-type": "application/json" }, body: JSON.stringify({ ref }), signal: AbortSignal.timeout(15 * 60_000) }).then(async (res) => {
      if (!res.ok) throw new HostRefused(`pulling ${ref}: the launcher answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return res.json();
    })).image,
  };
}
type LauncherBuilds = ReturnType<typeof launcherBuilds>;

// One build per app, repository, folder and commit in this install: a second caller, a restarted kernel or a preview's
// next pass joins it.
const buildId = (ws: WorkspaceId, app: AppSource & { repo: string }, context: string, sha: string, opts: AppBuildOptions) =>
  `ab-${createHash("sha256").update([ws, app.name, app.repo, context, sha, JSON.stringify(opts)].join("\n")).digest("hex").slice(0, 40)}`;
const COMPOSE_MAX = 256 * 1024;
// The most of a deploy's diff the reviewer reads (legacy's card cap); a larger change is deployed in smaller steps.
const CHANGE_MAX = 60_000;

export function appImages(d: { ws: WorkspaceId; git: GitCache; builds: LauncherBuilds; buildable(repo: string): boolean; never?(repo: string): boolean; now?: () => number }): AppImages {
  const now = d.now ?? Date.now;
  const sourceOf = (app: AppSource) => {
    if (app.thirdParty) throw new HostRefused(`app ${app.name} is a third-party module's: a third-party module deploys digest-pinned images only`);
    const repo = app.repo;
    if (!repo) throw new HostRefused(`app ${app.name} names no repository to build from: deploy a digest-pinned image`);
    // The instance repo changes only through apply, and no app builds from it (legacy `reach`).
    if (d.never?.(repo)) throw new HostRefused(`app ${app.name} may not build from ${repo}: it is the instance repository`);
    // Outside the install's orgs only an untrusted app builds, read anonymously (never with the install's credential).
    const anonymous = !d.buildable(repo);
    if (anonymous && !app.untrusted) throw new HostRefused(`app ${app.name}'s repository ${repo} is outside the orgs this install builds trusted apps from (the agents orgs, the synced github_orgs and local/*): add its org to github_orgs, or declare the app isolation: untrusted`);
    const path = (app.path ?? ".").replace(/^\.\/|\/$/g, "") || ".";
    if (path !== "." && !inside(path)) throw new HostRefused(`app ${app.name}'s path ${app.path} is not a folder inside its repository`);
    return { ...app, repo, path, anonymous };
  };

  // The commit to build: a preview's PR head now; a deploy's branch head, or a commit on that branch (legacy checkout).
  async function commitOf(app: AppSource & { repo: string; anonymous: boolean }, sha?: string): Promise<string> {
    if (sha !== undefined && !SHORT.test(sha)) throw new HostRefused("sha is 7-40 hex characters");
    if (app.pr !== undefined) {
      if (!sha || sha.length !== 40) throw new HostRefused("a preview builds one pull request head by its full sha");
      const head = await d.git.prHead(app.repo, app.pr);
      if (head !== sha) throw new HostRefused(`pull request #${app.pr} of ${app.repo} moved to ${head?.slice(0, 12) ?? "nothing"}`);
      await d.git.fetch(app.repo, sha, { anonymous: app.anonymous });
      return sha;
    }
    await d.git.fetch(app.repo, sha?.length === 40 ? sha : undefined, { anonymous: app.anonymous });
    // An app's branch is `main` unless it names one (legacy's registry default, and the previews').
    const branch = app.branch ?? "main";
    const tip = await d.git.resolve(app.repo, `refs/heads/${branch}`);
    if (!tip) throw new HostRefused(`branch ${branch} not found in ${app.repo}`);
    if (sha === undefined) return tip;
    // A commit's id or a unique prefix of it, never another name git would also read (a branch named in hex).
    const full = await d.git.resolve(app.repo, sha);
    if (!full?.startsWith(sha)) throw new HostRefused(`commit ${sha} is not in ${app.repo} (or names more than one)`);
    if (!(await d.git.descends(app.repo, full, tip))) throw new HostRefused(`commit ${full.slice(0, 12)} is not on ${app.repo}'s ${branch}`);
    return full;
  }

  // What a commit builds and runs: its compose file's services, each built from a folder (its context, options and build id)
  // or pulled by its image reference, with their container settings. A folder with no compose file builds its Dockerfile
  // with none.
  async function planOf(app: AppSource & { repo: string; path: string }, full: string) {
    const named = app.compose ?? "compose.yaml";
    const file = app.path === "." ? named : `${app.path}/${named}`;
    // A file at the commit, undefined when there is none; a link, a folder or one too big is refused.
    const read = async (p: string) => {
      const b = await d.git.blob(app.repo, full, p, COMPOSE_MAX).catch((e: unknown) => {
        throw new HostRefused(`app ${app.name}'s ${p} at ${full.slice(0, 12)}: ${e instanceof Error ? e.message : String(e)}`);
      });
      return b === "absent" ? undefined : b.toString("utf8");
    };
    // No compose file at the default name: the folder's Dockerfile, with no settings. One the app names must be there.
    const text = await read(file);
    if (text === undefined && app.compose !== undefined) throw new HostRefused(`app ${app.name}'s ${file} is not in ${app.repo} at ${full.slice(0, 12)}`);
    const c = text === undefined ? { main: { name: "", build: { context: app.path, args: {} }, run: { env: {} } }, others: [] } : await parseCompose(text, app.path, read, app.healthHost ? { healthHost: app.healthHost } : {});
    const builds = new Map<string, { id: string; context: string; opts: AppBuildOptions }>();
    const part = (p: ComposePart) => {
      if (!p.build) return { part: p };
      const checked = AppBuildOptions.safeParse({ ...(p.build.dockerfile ? { dockerfile: p.build.dockerfile } : {}), ...(p.build.target ? { target: p.build.target } : {}), args: p.build.args });
      if (!checked.success) throw new HostRefused(`app ${app.name}'s build${p.name ? ` of ${p.name}` : ""}: ${checked.error.issues[0]?.message ?? "options not allowed"}`);
      // Services built from the same folder with the same options share one build.
      const b = { id: buildId(d.ws, app, p.build.context, full, checked.data), context: p.build.context, opts: checked.data };
      builds.set(b.id, b);
      return { part: p, build: b.id };
    };
    return { main: part(c.main), others: c.others.map(part), builds: [...builds.values()] };
  }

  const uploads = new Map<string, Promise<z.infer<typeof AppBuildView>>>();
  async function upload(app: AppSource & { repo: string }, plan: { id: string; context: string; opts: AppBuildOptions }, full: string) {
    const ctx = await d.git.appContext(app.repo, full, plan.context, CONTEXT_MAX).catch((e: unknown) => {
      throw new HostRefused(e instanceof Error ? e.message : String(e));
    });
    if (!ctx) throw new HostRefused(`${app.repo} has no folder ${plan.context} at ${full.slice(0, 12)}`);
    try {
      return await d.builds.start(app.name, plan.id, Bun.file(ctx.file), plan.opts);
    } finally {
      ctx.done();
    }
  }
  // A pull in flight per reference: a second caller joins it.
  const pulls = new Map<string, Promise<string>>();
  const pull = (ref: string) => {
    const now = pulls.get(ref);
    if (now) return now;
    const p = d.builds.pull(ref).finally(() => pulls.delete(ref));
    pulls.set(ref, p);
    return p;
  };

  // The log's last lines, at most 4,000 characters: the reply stays small, the whole log stays on the launcher.
  const failed = (app: AppSource, sha: string, log: string, deterministic = false) =>
    new BuildFailed(`app ${app.name}'s image didn't build at ${sha.slice(0, 12)}:\n${log.trim().split("\n").slice(-30).join("\n").slice(-4000)}`, deterministic);

  return {
    async change(raw, from, sha) {
      const app = sourceOf(raw);
      const folder = app.path === "." ? ":(top)" : `:(top,literal)${app.path}`;
      const subject = ((await d.git.message(app.repo, sha).catch(() => undefined)) ?? "").split("\n")[0] ?? "";
      const got = await d.git.diffOf(app.repo, sha, from ?? null, [folder], CHANGE_MAX).catch((e: unknown) => (console.error(`apps: reading ${app.name}'s change at ${sha.slice(0, 12)} failed`, e), undefined));
      return { diff: got?.diff ?? "", truncated: got === undefined || got.cut, subject };
    },
    async image(raw, sha, o = {}) {
      const deadline = now() + (o.waitMs ?? 0);
      const app = sourceOf(raw);
      const full = await commitOf(app, sha);
      const plan = await planOf(app, full);
      // One build, waited for until the deadline: its image, or undefined while it still builds.
      const built = async (b: (typeof plan.builds)[number]): Promise<string | undefined> => {
        const { id } = b;
        // `sent`: this call sent the context; `joined`: it saw the build running. Either way the build's failure is its answer.
        let sent = false, joined = false;
        for (;;) {
          // An upload this kernel is still sending is the current attempt, whatever an earlier one left on the launcher.
          const sending = uploads.get(id);
          const s = sending ? ({ state: "building" } as const) : await d.builds.status(app.name, id);
          if (s.state === "ready") return s.image;
          if (s.state === "building") joined = true;
          // A failure seen before this call sent or joined anything is an earlier attempt's: this call builds again (legacy rebuilt
          // on every deploy).
          if (s.state === "failed" && (sent || joined || o.retry === false)) throw failed(app, full, s.log, s.deterministic === true);
          if (s.state === "missing" || s.state === "failed") {
            // Sent once per call: a launcher that restarts mid-build is joined again by the next call.
            if (sent || joined) throw new HostRefused(`app ${app.name}'s build at ${full.slice(0, 12)} was interrupted (the launcher restarted): deploy again`);
            // The context goes up in the background (one upload per build here, which a second caller joins): a slow fetch or
            // upload still answers `building` at the deadline.
            const up = upload(app, b, full).finally(() => uploads.delete(id));
            uploads.set(id, up);
            sent = true;
            const started = await Promise.race([up, Bun.sleep(Math.max(deadline - now(), 0)).then(() => undefined)]);
            if (started === undefined) {
              up.catch((e: unknown) => console.error(`apps: sending ${app.name}'s build context at ${full.slice(0, 12)} failed`, e));
              return undefined;
            }
            if (started.state === "ready") return started.image;
            continue;
          }
          if (now() >= deadline) return undefined;
          // Joined to an upload in flight: its end (or the poll) comes first, and its refusal is this call's answer too.
          const wait = Bun.sleep(Math.min(POLL_MS, Math.max(deadline - now(), 0) + 10));
          await (sending ? Promise.race([sending, wait]) : wait);
        }
      };
      // Every build at once, and every pulled image (pinned by its digest): the app is ready when all of them are.
      const refs = [...new Set([plan.main, ...plan.others].flatMap((x) => (x.part.image !== undefined && !x.build ? [x.part.image] : [])))];
      const pending = Promise.all(refs.map(async (r) => [r, await pull(r)] as const));
      const [images, pinned] = await Promise.all([
        Promise.all(plan.builds.map(async (b) => [b.id, await built(b)] as const)),
        Promise.race([pending, Bun.sleep(Math.max(deadline - now(), 0)).then(() => undefined)]),
      ]);
      if (pinned === undefined) pending.catch((e: unknown) => console.error(`apps: pulling ${app.name}'s images failed`, e));
      const byBuild = new Map(images);
      const byRef = new Map(pinned ?? []);
      if (pinned === undefined || images.some(([, i]) => i === undefined)) return { building: true, sha: full };
      const imageOf = (x: (typeof plan.others)[number]) => (x.build ? byBuild.get(x.build) : byRef.get(x.part.image ?? "")) ?? "";
      const services = plan.others.map((x) => ({ name: x.part.name, image: imageOf(x), ...x.part.run, ...(x.part.restart ? { restart: x.part.restart } : {}), ...(x.part.late ? { late: x.part.late } : {}), ...(x.part.needs ? { needs: x.part.needs } : {}), ...(x.part.health ? { health: x.part.health } : {}) }));
      const run: ComposeRun = { ...plan.main.part.run, ...(services.length ? { service: plan.main.part.name, services, ...(plan.main.part.needs ? { needs: plan.main.part.needs } : {}) } : {}) };
      return { image: imageOf(plan.main), sha: full, run };
    },
    commit: async (raw, sha) => commitOf(sourceOf(raw), sha),
    async noAutoRollback(raw, sha) {
      const app = sourceOf(raw);
      if (!/^[0-9a-f]{40}$/.test(sha)) return false;
      const message = await d.git.message(app.repo, sha);
      // A message that can't be read keeps the watch off (a security fix's opt-out must never be missed).
      return message === undefined || /^No-Auto-Rollback:/im.test(message);
    },
    async state(raw, sha) {
      const app = sourceOf(raw);
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new HostRefused("sha is a full commit sha");
      const plan = await planOf(app, sha);
      // The app's builds together: building while any builds (or an image is still being pulled), failed if any failed.
      const states = await Promise.all(plan.builds.map(async ({ id }) => (uploads.has(id) ? "building" : (await d.builds.status(app.name, id)).state)));
      if ([plan.main, ...plan.others].some((x) => x.part.image !== undefined && pulls.has(x.part.image))) states.push("building");
      return { state: (["building", "failed", "missing"] as const).find((x) => states.includes(x)) ?? "ready" };
    },
    async pull(ref, o = {}) {
      const p = pull(ref);
      if (o.waitMs === undefined) return p;
      const got = await Promise.race([p, Bun.sleep(o.waitMs).then(() => undefined)]);
      if (got === undefined) p.catch((e: unknown) => console.error(`apps: pulling ${ref} failed`, e));
      return got;
    },
    async keep(name, keep) {
      // The tag grammar checks the name before the launcher sees it.
      appImageTag(name, `ab-${"0".repeat(40)}`);
      await d.builds.prune(name, keep.filter((k) => /^sha256:[0-9a-f]{64}$/.test(k)));
    },
  };
}
