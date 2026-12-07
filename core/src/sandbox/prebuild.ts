import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ComputerYaml, REPO_IMAGE, setupDecl } from "../../launcher/protocol.ts";
import { SandboxId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { serialPass } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { queuedExpiryMs } from "./decide.ts";
import type { GitCache } from "./git.ts";

// Prebuilt repo images (Ramp's pattern): on a schedule, each repo the install codes in gets an image of the computer image
// with the repo cloned at /workspace/repo and its declared `setup` already run, so a session starts warm. A build runs only
// when the repo's cache key changes (the base image, the setup command, the bytes of its `cache_key` files); it is a
// `build` sandbox the reconciler drives, and its exit transaction marks the `core.repo_images` row ready or failed.
// A key whose setup failed is not built again until the key changes (a fix to setup or its lockfile, or a new base); a
// build that never ran (lost, no computer) drops its row, so the next pass tries again.

export type PrebuildDeps = {
  launcher: LauncherClient;
  git: GitCache;
  // The computer image sessions run when no repo image is ready, and every repo image's base.
  baseImage(): string;
  // The repos sessions may reach: a repo outside that is never built.
  listed(repo: string): boolean;
  now(): Date;
  whenOpen(): Promise<void>;
};

export const BuildSpec = z.object({ repo: z.string(), head: z.string(), key: z.string(), tag: z.string(), base: z.string(), dockerfile: z.string() }).strict();
export type BuildSpec = z.infer<typeof BuildSpec>;

const LOCK = "select pg_try_advisory_lock(hashtext('sandbox-prebuilder')) as ok";
const UNLOCK = "select pg_advisory_unlock(hashtext('sandbox-prebuilder'))";
export const BUILD_MS = 30 * 60_000;
const KEEP = 2;
const RECENT_DAYS = 14;

// The tag a repo image gets: Docker's grammar, lowercase, one per repo and key.
export const repoImageTag = (repo: string, key: string) => `${REPO_IMAGE}${repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}:${key.slice(0, 12)}`;

// The build's Dockerfile: the bundle cloned at the repo's default-branch head, setup run as a session would run it (network
// on, no credential), the marker the runner reads, and a workspace any session uid may write.
export function buildDockerfile(o: { repo: string; head: string; key: string; computer: ComputerYaml }): string {
  const setup = o.computer.setup ?? "true";
  return [
    "FROM base",
    `LABEL ai.aidenhq.keep="true" ai.aidenhq.repo=${JSON.stringify(o.repo)} ai.aidenhq.cache-key=${JSON.stringify(o.key)}`,
    "ENV HOME=/workspace/.aidenhq/home",
    // The session's package-manager defaults (7-day minimum age and the rest), as the runner seeds a session's home.
    'RUN mkdir -p "$HOME" && if [ -d /etc/aidenhq/home ]; then cp -a /etc/aidenhq/home/. "$HOME"/; fi',
    `RUN --mount=type=bind,source=repo.bundle,target=/tmp/repo.bundle git clone -q /tmp/repo.bundle /workspace/repo && git -C /workspace/repo remote remove origin && git -C /workspace/repo checkout -q --detach ${o.head}`,
    "WORKDIR /workspace/repo",
    `RUN ${JSON.stringify(["bash", "-lc", setup])}`,
    `RUN echo ${JSON.stringify(`${o.head} ${setupDecl(o.computer)}`)} > /workspace/.aidenhq-setup && chmod -R a+rwX /workspace`,
    "WORKDIR /workspace",
    "",
  ].join("\n");
}

export function startPrebuilder(store: Store, d: PrebuildDeps, o: { everyMs: number } = { everyMs: 30 * 60_000 }) {
  let open = false;
  let closed = false;
  const opened = d.whenOpen().then(() => {
    open = true;
  });

  async function pass() {
    if (!open || closed) return;
    const lock = await store.pool.connect();
    try {
      if (!(await lock.query(LOCK)).rows[0]?.ok) return;
      try {
        const { rows } = await store.pool.query(
          `select workspace_id, repo from (
             select workspace_id, unnest(repos) as repo from core.projects
             union select workspace_id, spec->>'repo' from core.sandboxes where kind = 'session' and created_at > now() - make_interval(days => $1)
           ) r where repo is not null group by workspace_id, repo order by workspace_id, repo`,
          [RECENT_DAYS],
        );
        for (const r of rows) {
          const ws = WorkspaceId.parse(r.workspace_id), repo = z.string().parse(r.repo);
          if (!d.listed(repo)) continue;
          await one(ws, repo).catch((e: unknown) => console.error(`prebuild: ${repo} could not be prebuilt`, e));
          await retain(ws, repo).catch((e: unknown) => console.error(`prebuild: ${repo}'s old images could not be removed`, e));
        }
      } finally {
        await lock.query(UNLOCK).catch(() => undefined);
      }
    } finally {
      lock.release();
    }
  }

  async function one(ws: WorkspaceId, repo: string) {
    const { head } = await d.git.fetch(repo);
    const file = await d.git.readFile(repo, head, ".aidenhq/computer.yaml");
    if (!file) return;
    const computer = ComputerYaml.parse(Bun.YAML.parse(file.toString("utf8")) ?? {});
    if (!computer.setup) return;
    const base = d.baseImage();
    const keyed: string[] = [];
    for (const f of computer.cache_key ?? []) {
      const bytes = await d.git.readFile(repo, head, f);
      keyed.push(bytes ? createHash("sha256").update(bytes).digest("hex") : "missing");
    }
    // The workspace and repo are in the key, so no two repos (or installs) ever share a tag; with no cache_key the head is,
    // as the runner reuses setup only at the commit that ran it.
    const key = createHash("sha256").update(JSON.stringify([ws, repo, base, computer.setup, computer.cache_key ?? head, keyed])).digest("hex");
    const tag = repoImageTag(repo, key);
    const id = SandboxId.parse(`bld_${createHash("sha256").update(`${ws}:${key}:${randomUUID()}`).digest("hex").slice(0, 32)}`);
    const spec: BuildSpec = { repo, head, key, tag, base, dockerfile: buildDockerfile({ repo, head, key, computer }) };
    await store.tx(async (tx) => {
      const made = await tx.query(
        "insert into core.repo_images (workspace_id, repo, cache_key, base_image, state, build_id) values ($1, $2, $3, $4, 'building', $5) on conflict do nothing",
        [ws, repo, key, base, id],
      );
      if (!made.rowCount) return;
      // The launcher kills a build at its own limit; the row's deadline also covers waiting for a computer.
      await tx.query("insert into core.sandboxes (workspace_id, id, kind, spec, deadline_at) values ($1, $2, 'build', $3, $4)", [ws, id, JSON.stringify(spec), new Date(d.now().getTime() + queuedExpiryMs + BUILD_MS)]);
      await tx.query("select pg_notify('sandbox', $1)", [id]);
    });
  }

  // The newest two ready images per repo stay; an older one goes once no live sandbox names it (Docker refuses to remove an
  // image a container still uses, and it is tried again next pass).
  async function retain(ws: WorkspaceId, repo: string) {
    const { rows } = await store.pool.query(
      `select cache_key, image from core.repo_images i where workspace_id = $1 and repo = $2 and state = 'ready'
         and not exists (select 1 from core.sandboxes s where s.workspace_id = i.workspace_id and s.image = i.image and s.state in ('launching', 'running', 'stopping'))
       order by built_at desc offset $3`,
      [ws, repo, KEEP],
    );
    for (const r of rows) {
      if (!(await d.launcher.removeImage(z.string().parse(r.image)))) continue;
      await store.pool.query("delete from core.repo_images where workspace_id = $1 and repo = $2 and cache_key = $3", [ws, repo, r.cache_key]);
    }
  }

  const loop = serialPass("prebuild", pass, o.everyMs);
  void opened.then(() => loop.kick());
  return {
    pass: async () => {
      await opened;
      await loop.run();
    },
    async close() {
      closed = true;
      await loop.close();
    },
  };
}
