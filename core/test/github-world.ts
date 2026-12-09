import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy, type AppMint } from "../src/modhost/index.ts";
import { localCodeHost } from "../src/sandbox/index.ts";
import type { ToolResult } from "../src/writes/index.ts";
import { fakeHttp } from "./fakes/http-vendor.ts";
import type { WorldOpts } from "./fixture.ts";
import { hostWorld } from "./modhost-world.ts";
import { until } from "./until.ts";

// The real github module (core/modules/github) with GitHub's REST and GraphQL API pointed at one fake vendor: a copy of
// the module whose manifest names the fake as its base, GraphQL host and log host, and whose entry builds the module with
// the fake's address. The module's own code runs unchanged.

const GITHUB = new URL("../modules/github/", import.meta.url).pathname;
export const CONN = "github";

// `stubs`: other official modules beside it (a manifest body and, optionally, a worker entry), such as one declaring a
// `publish_scope`.
// `publish`: the install's publish settings (no computers run here: the launcher is unreachable), so PRs may open; `repos`:
// the folder of the local code host's bare repos (`local/<name>` is `<repos>/<name>.git`), which the kernel's git cache fetches.
// `review`: the AI reviewer, run between a destructive write's intent and its send (default: approve).
// `modules`: other real official modules loaded beside it unchanged (their tests left out), such as ship and code-review.
// `app`, `checker`: the install's GitHub App and the checker App, minted against the fake's address.
const delegate = (get: () => AppMint | undefined): AppMint => ({
  token: async (t, p, o) => get()?.token(t, p, o),
  forget: (t) => get()?.forget(t),
  refused: (t, p) => get()?.refused?.(t, p),
  lacks: (t, p) => get()?.lacks?.(t, p) ?? false,
  identity: async () => get()?.identity?.(),
});

export async function githubWorld(o: { moduleTicks?: boolean; modules?: string[]; stubs?: Record<string, { manifest: string; main?: string; agent?: string }>; localStubs?: Record<string, { manifest: string; main?: string; agent?: string }>; publish?: { instanceRepo?: string; listed?: (repo: string) => boolean; repos?: string }; review?: () => Promise<void>; app?: (api: string) => AppMint; checker?: (api: string) => AppMint; dynamicMints?: boolean; loop?: WorldOpts["loop"] } = {}) {
  const vendor = await fakeHttp();
  // What a pooled world's tests vary without a new world: the review hook and the scope's `listed`.
  const hooks: { review?: (() => Promise<void>) | undefined; listed?: ((repo: string) => boolean) | undefined; app?: AppMint | undefined; checker?: AppMint | undefined } = { review: o.review, listed: o.publish?.listed };
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-github-"));
  const dir = join(root, "github");
  cpSync(GITHUB, dir, { recursive: true });
  const manifest = readFileSync(join(dir, "manifest.yaml"), "utf8")
    .replaceAll("base: https://api.github.com", `base: "${vendor.url}"`)
    .replace(/entry: src\/main\.ts/, "entry: src/test-main.ts")
    .replace("host: api.github.com", `host: "${host}"`)
    .replace(/\nhttp:\n {2}hosts:\n(?: {4}- .+\n)+/, `\nhttp:\n  hosts:\n    - "${host}"\n`);
  writeFileSync(join(dir, "manifest.yaml"), manifest);
  for (const name of o.modules ?? []) cpSync(new URL(`../modules/${name}/`, import.meta.url).pathname, join(root, name), { recursive: true, filter: (p) => !p.includes("/test") });
  // `localStubs`: the same, as the install's own (local) modules.
  const local = join(root, ".local");
  for (const [at, stubs] of [[root, o.stubs ?? {}], [local, o.localStubs ?? {}]] as const) {
    for (const [name, stub] of Object.entries(stubs)) {
      mkdirSync(join(at, name, "src"), { recursive: true });
      writeFileSync(join(at, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${stub.manifest}\n`);
      if (stub.main) writeFileSync(join(at, name, "src", "main.ts"), stub.main);
      if (stub.agent) {
        mkdirSync(join(at, name, "agents", stub.agent), { recursive: true });
        writeFileSync(join(at, name, "agents", stub.agent, "AGENTS.md"), "A stand-in agent.\n");
      }
    }
  }
  writeFileSync(join(dir, "src", "test-main.ts"), `import { github } from "./main.ts";\nexport default github({ rest: ${JSON.stringify(vendor.url)} });\n`);
  const h = await hostWorld({
    ...(o.moduleTicks ? { moduleTicks: true } : {}),
    dirs: { official: root, ...(o.localStubs ? { local } : {}) },
    livenessMs: 10_000,
    ...(o.loop ? { loop: o.loop } : {}),
    // The AI reviewer approves every destructive write here: what reaches GitHub is under test, not the review.
    review: async () => (await hooks.review?.(), { decision: "approve", reason: "test" }),
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: { [`${CONN}/default`]: { authorization: "Bearer token-gh" } },
    // `dynamicMints`: both Apps are always there, as in production, and whichever a test sets (`useApp`, `useChecker`) is the one that answers.
    ...(o.dynamicMints ? { mints: { install: delegate(() => hooks.app), checker: delegate(() => hooks.checker) } } : o.app || o.checker ? { mints: { ...(o.app ? { install: o.app(vendor.url) } : {}), ...(o.checker ? { checker: o.checker(vendor.url) } : {}) } } : {}),
    ...(o.publish
      ? {
          code: {
            launcher: { url: "http://127.0.0.1:9", key: () => "k", boxUrl: "http://127.0.0.1:9" },
            codeHost: localCodeHost(o.publish.repos ?? join(root, "repos")),
            dataDir: join(root, "data"),
            scope: { listed: (repo: string) => hooks.listed?.(repo) ?? true, agentsOrgs: () => [] },
            publish: { instanceRepo: () => o.publish?.instanceRepo, productRepo: () => undefined, platform: () => false, securityPrs: () => undefined },
            price: () => "unlisted" as const,
            openrouterKey: () => undefined,
            image: () => "img",
          },
        }
      : {}),
  });
  await h.host.credentials.put(CONN, "default", { access_token: "token-gh" });
  await h.host.refresh();
  const loaded = await h.q("select state, why from core.modules where name = 'github'");
  if (loaded[0]?.state !== "loaded") throw new Error(`github did not load: ${String(loaded[0]?.why)}`);
  const agent = await h.agent("assistant");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection like 'github%'", [h.ws, agent]);
  const call = async (tool: string, args: unknown, connection = CONN): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection, tool, args })), {}));
    await h.task(agent);
    return until(`${tool} to answer`, async () => result, 20_000);
  };
  const touched = new Set<string>();
  const setting = async (key: string, value: unknown) => {
    touched.add(key);
    const subject = { kind: "setting" as const, key };
    const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
    const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
    if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
  };
  const initial = { ...hooks };
  const defaultAnswer = vendor.state.answer;
  // Back to a fresh world's state for the next test of a pool: the vendor's record and answers, the hooks, and the module's tables.
  const reset = async () => {
    vendor.seen.length = 0;
    vendor.state.answer = defaultAnswer;
    Object.assign(hooks, initial, { app: undefined, checker: undefined });
    // What the module said on the feed: the feed dedupes by what happened to a PR, which tests reuse.
    await h.db.owner.pool.query("delete from events.log where workspace_id = $1 and source = 'github'", [h.ws]);
    await h.db.owner.pool.query("delete from core.flow_churn where workspace_id = $1", [h.ws]);
    // A setting a test saved goes back to its default.
    for (const key of touched) await setting(key, null);
    touched.clear();
    const tables = await h.q("select tablename from pg_tables where schemaname = 'mod_github' and tablename <> 'aidenhq_migrations'");
    // Row deletes, not truncate: a worker still finishing the last test's write must not deadlock on a table lock.
    for (const t of tables) await h.db.owner.pool.query(`delete from mod_github.${String(t.tablename)}`);
  };
  return {
    h,
    vendor,
    agent,
    hooks,
    reset,
    useApp: (make: (api: string) => AppMint) => void (hooks.app = make(vendor.url)),
    useChecker: (make: (api: string) => AppMint) => void (hooks.checker = make(vendor.url)),
    call,
    setting,
    async close() {
      await h.close();
      await vendor.close();
    },
  };
}
export type GithubWorld = Awaited<ReturnType<typeof githubWorld>>;

// The world a file's tests share: `get(key, opts)` builds it the first time a key is asked for and hands the same one back,
// reset, for the next test with that key, so a file pays one boot per run of tests with the same configuration instead of one per
// test (a test file lists its tests grouped by key). Asking for another key closes the world first: loops of idle worlds cost
// CPU and database connections. Tests of a file run one at a time, and each names its own tasks, repos and branches.
export function githubPool() {
  let current: { key: string; w: GithubWorld } | undefined;
  return {
    async get(key: string, o: Parameters<typeof githubWorld>[0] = {}): Promise<GithubWorld> {
      if (current?.key === key) {
        await current.w.reset();
        return current.w;
      }
      await this.closeAll();
      current = { key, w: await githubWorld(o) };
      return current.w;
    },
    async closeAll() {
      const w = current?.w;
      current = undefined;
      await w?.close();
    },
  };
}
