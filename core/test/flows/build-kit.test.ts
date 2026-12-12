import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildKit } from "../../src/board/index.ts";
import type { AgentId } from "../../src/kinds/index.ts";
import { KIT_KINDS, kitFiles, netPolicy } from "../../src/modhost/index.ts";
import { instanceModule } from "../../src/runtime/index.ts";
import { gitCache, localCodeHost, proposalRefusal } from "../../src/sandbox/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Every build kit, served under a new name and written unchanged as a local module, loads and runs its own step.

const worlds: HostWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
const hub = join(import.meta.dir, "../../modules/library-hub");
const fail = (why: string): never => {
  throw new Error(why);
};

// The kit as the builder gets it, written into a fresh local root under its new name.
type KitKind = Parameters<typeof kitFiles>[1];
function local(kind: KitKind, name: string): string {
  const k = kitFiles(hub, kind, name, { org: "acme-agents" });
  if ("refused" in k) return fail(k.refused);
  const root = mkdtempSync(join(tmpdir(), "ahq-kit-"));
  for (const f of k.files) {
    mkdirSync(dirname(join(root, name, f.path)), { recursive: true });
    writeFileSync(join(root, name, f.path), f.text);
  }
  return root;
}
// The agents a kit runs under, standing in for chief-of-staff.
function chief(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-chief-"));
  const dir = join(root, "chief-of-staff");
  for (const key of ["chief-of-staff", "assistant"]) {
    mkdirSync(join(dir, "agents", key), { recursive: true });
    writeFileSync(join(dir, "agents", key, "AGENTS.md"), `${key}, a stand-in.\n`);
  }
  writeFileSync(join(dir, "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: chief-of-staff\ntitle: Chief of staff\ndescription: Stand-in.\nagents:\n  chief-of-staff: { name: Aiden }\n  assistant: { name: Researcher }\n");
  // The shared skill the teammate kits list,.
  mkdirSync(join(root, "tasks/skills/delegate-work"), { recursive: true });
  writeFileSync(join(root, "tasks/skills/delegate-work/SKILL.md"), "---\nname: delegate-work\ndescription: Stand-in.\n---\nDelegate.\n");
  writeFileSync(join(root, "tasks/manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: tasks\ntitle: Tasks\ndescription: Stand-in.\n");
  // The apps platform the app kit requires.
  mkdirSync(join(root, "apps-platform"), { recursive: true });
  writeFileSync(join(root, "apps-platform/manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: apps-platform\ntitle: Apps\ndescription: Stand-in.\n");
  return root;
}

async function start(kind: KitKind, name: string, o: Partial<Parameters<typeof hostWorld>[0]> = {}) {
  const w = await hostWorld({ livenessMs: 20_000, dirs: { official: chief(), local: local(kind, name) }, ...o });
  worlds.push(w);
  if (!w.host.registry.modules.has(name)) fail(`${name} did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  expect(w.host.registry.modules.get(name)?.tier).toBe("local");
  return w;
}
const agentOf = async (w: HostWorld, key: string): Promise<AgentId> => (await w.q("select id from core.agents where key = $1", [key]))[0]?.id ?? fail(`no agent ${key}`);
async function call(w: HostWorld, agent: AgentId, c: { connection: string; tool: string; args: unknown }): Promise<ToolResult> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool(c.tool, c)), {}));
  await w.task(agent);
  return until(`${c.connection}.${c.tool} to answer`, async () => result, 20_000);
}
// Past a schedule's first slot, so one pass files its run.
async function runRoutine(w: HostWorld, key: string) {
  const at = new Date(String((await w.q("select next_at from core.schedules where key = $1", [key]))[0]?.next_at ?? fail(`no schedule ${key}`))).getTime();
  w.clock.offsetMs = at + 60_000 - Date.now();
  await w.core.pass();
}

test("the feature kit makes a worker write", async () => {
  const w = await start("feature", "my-notes");
  const bot = await agentOf(w, "my-notes-bot");
  expect(await w.q("select skills from core.agents where key = 'my-notes-bot'")).toEqual([{ skills: ["my-notes.my-notes-howto"] }]);
  expect(await call(w, bot, { connection: "my-notes", tool: "kit_note", args: { text: "first" } })).toMatchObject({ kind: "ok" });
}, 60_000);

test("the agent kit runs its routine", async () => {
  const w = await start("agent", "summary");
  const bot = await agentOf(w, "summary-bot");
  let ran = 0;
  w.bodies.set(bot, async () => (ran++, { close: "done" }));
  await runRoutine(w, "summary.summary-daily");
  await until("the routine's run", async () => ran > 0 || undefined, 20_000);
}, 60_000);

test("the recipe kit runs held to its uses", async () => {
  const w = await start("recipe", "digest");
  const [s] = await w.q("select task_template from core.schedules where key = 'digest.digest-digest'");
  expect(s?.task_template.tools).toEqual(["core.notify", "core.task_list"]);
}, 60_000);

test("the connection kit lists and calls the vendor's tools", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }, { name: "create_note", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
  const w = await start("connection", "notes-vendor", { net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }), settings: { get: (_m, key) => (key === "notes-vendor-url" ? vendor.url : undefined) } });
  await w.host.refresh();
  expect((await w.q("select tool, access from core.tools where connection = 'notes-vendor' order by tool")).map((r) => [r.tool, r.access])).toEqual([["create_note", "write"], ["search", "read"]]);
  const agent = await w.agent("reader");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'notes-vendor', 'search')", [w.ws, agent]);
  expect(await call(w, agent, { connection: "notes-vendor", tool: "search", args: {} })).toMatchObject({ kind: "ok" });
  expect(vendor.calls.map((c) => c.name)).toEqual(["search"]);
}, 60_000);

test("a name YAML would read as a boolean or null is still a module's name", async () => {
  for (const name of ["true", "null"]) {
    const w = await start("recipe", name);
    expect(w.host.registry.modules.get(name)?.manifest.name).toBe(name);
  }
}, 60_000);

test("every kit, as served and proposed unchanged, passes the proposal's own checks", () => {
  const kinds = readdirSync(join(hub, "kits"));
  expect(kinds.length).toBeGreaterThan(5);
  for (const kind of kinds) {
    expect(KIT_KINDS as readonly string[]).toContain(kind);
    const k = kitFiles(hub, kind as KitKind, "my-mod");
    if ("refused" in k) throw new Error(`${kind}: ${k.refused}`);
    const files = Object.fromEntries(k.files.map((f) => [f.path, f.text]));
    expect(proposalRefusal({ name: "my-mod", base: "a".repeat(40), files, plan: "A plan." })).toBeUndefined();
    // The builder's name replaces the kit's whole word everywhere, and nothing is left of it.
    // The shared page kit's markers are the frame's and stay as they are.
    expect(JSON.stringify(files)).not.toMatch(/(?<![A-Za-z0-9_])kit(?![A-Za-z0-9_]|:(?:css|js)\*\/)/);
    if (kind === "feature") {
      expect(files["src/main.ts"]).toContain("ui://my-mod/page");
      expect(files["src/main.ts"]).toContain('<script>/*kit:js*/\nstart("my-mod", () => {});</script>');
    }
  }
});

test("the service kit's worker reaches its own container", async () => {
  const container = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(`hello ${new URL(req.url).pathname}`) });
  try {
    const w = await start("service", "my-box", { serviceUrl: () => container.url.href });
    expect(w.host.registry.modules.get("my-box")?.manifest.services?.["my-box"]?.port).toBe(80);
    const bot = await agentOf(w, "my-box");
    const out = await call(w, bot, { connection: "my-box", tool: "kit_get", args: { path: "/x" } });
    expect(out).toMatchObject({ kind: "ok", result: { status: 200, body: "hello /x" } });
  } finally {
    await container.stop(true);
  }
}, 60_000);

test("a teammate kit loads as the builder's agent and routine", async () => {
  for (const [kind, routine] of [["pr-review-chaser", "sweep"], ["digest-writer", "digest"]] as const) {
    const w = await start(kind, "my-mate");
    expect((await w.q("select key from core.agents where key = 'my-mate'")).length).toBe(1);
    expect(await w.q("select key from core.schedules where key = $1", [`my-mate.my-mate-${routine}`])).toHaveLength(1);
    const [row] = await w.q("select name from core.agents where key = 'my-mate'");
    expect(row?.name).toBeTruthy();
  }
}, 120_000);

test("the triage kit's routine is its agent's subscription to the feed", async () => {
  const w = await start("triage-bot", "my-feed");
  expect((await w.q("select key from core.agents where key = 'my-feed'")).length).toBe(1);
  expect((await w.q("select 1 from core.subscriptions s join core.agents a on a.id = s.agent_id where a.key = 'my-feed'")).length).toBeGreaterThan(0);
}, 60_000);

test("the app kit loads as an app and the agent that owns it, its repository in the agents org under the builder's name", async () => {
  const w = await start("app", "my-tracker");
  const manifest = w.host.registry.modules.get("my-tracker")?.manifest;
  expect(manifest?.apps?.[0]).toMatchObject({ name: "my-tracker", own_repo: "acme-agents/my-tracker", owner: "my-tracker-agent" });
  expect((await w.q("select key from core.agents where key = 'my-tracker-agent'")).length).toBe(1);
  expect(await w.q("select key from core.schedules where key = 'my-tracker.my-tracker-agent-daily'")).toHaveLength(1);
}, 60_000);

describe("build_kit(module)", () => {
  // `build_kit(module)` hands down a local module's files from the instance repository. The proposal replaces the whole folder, so
  // an entry the download leaves out (a symlink, a submodule) must refuse it rather than be silently deleted by the proposal.

  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const BOUNDS = { files: 200, file: 400_000, total: 800_000, isText: (s: string) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) };
  const hub = join(import.meta.dir, "../../modules/library-hub");
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const f of cleanups.splice(0).reverse()) f();
  });

  type Extra = (work: string, git: (...a: string[]) => string) => boolean | void;
  // An instance repo at `local/instance` behind the kernel's git cache, holding `modules/mine`. `extra` may add working files
  // (they are committed with everything else) or a gitlink only a hand-built tree can hold (then it commits its own and returns true).
  async function instance(extra: Extra): Promise<ReturnType<typeof buildKit>> {
    const root = mkdtempSync(join(tmpdir(), "ahq-bk-mod-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const work = join(root, "work");
    mkdirSync(join(work, "modules/mine"), { recursive: true });
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(work, "modules/mine/manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: mine\ntitle: M\ndescription: D.\n");
    writeFileSync(join(work, "modules/mine/notes.md"), "n\n");
    if (!extra(work, git)) {
      git("add", "-A");
      git("commit", "-q", "-m", "change");
    }
    mkdirSync(join(root, "bare"), { recursive: true });
    execFileSync("git", ["clone", "-q", "--bare", work, join(root, "bare/instance.git")], { env });
    const cache = gitCache(join(root, "cache"), localCodeHost(join(root, "bare")));
    return buildKit({
      kit: (kind, name) => {
        const k = KIT_KINDS.find((x) => x === kind);
        return k ? kitFiles(hub, k, name) : { refused: "no kit" };
      },
      kinds: KIT_KINDS,
      bounds: BOUNDS,
      existing: (name) => instanceModule(cache, "local/instance", name),
      propose: async () => ({ commit: "d".repeat(40) }),
      stillOwner: async () => true,
    });
  }

  const mktree = (work: string, list: string) => execFileSync("git", ["-C", work, "mktree"], { input: list, encoding: "utf8", env }).trim();
  const buildKitTool = (k: ReturnType<typeof buildKit>) => {
    const tool = k.tools.find((t) => t.name === "build_kit");
    if (!tool) throw new Error("no build_kit tool");
    return tool;
  };
  const ctx = { ws: "w", user: "u", origin: "http://127.0.0.1" } as never;

  test("build_kit(module) hands down a module's files at its commit, with the base a proposal names", async () => {
    const k = await instance(() => undefined);
    const out = await buildKitTool(k).run(ctx, { module: "mine" });
    expect(out).toMatchObject({ text: expect.any(String), data: { files: 2, base: expect.stringMatching(/^[0-9a-f]{40}$/) } });
  });

  test("build_kit(module) refuses a module holding a symlink instead of dropping it from the folder", async () => {
    const k = await instance((work) => symlinkSync("/etc/passwd", join(work, "modules/mine/passwd")));
    expect(await buildKitTool(k).run(ctx, { module: "mine" })).toMatchObject({ kind: "refused", code: "not_movable" });
  });

  test("build_kit(module) refuses a module holding a submodule instead of dropping it from the folder", async () => {
    // `git mktree` reads a list; a gitlink is mode 160000 with the submodule's commit as its object.
    const k = await instance((work, git) => {
      writeFileSync(join(work, ".blob"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: mine\ntitle: M\ndescription: D.\n");
      const manifest = git("hash-object", "-w", ".blob");
      const mine = mktree(work, `100644 blob ${manifest}\tmanifest.yaml\n160000 commit ${"a".repeat(40)}\tvendored\n`);
      const modules = mktree(work, `040000 tree ${mine}\tmine\n`);
      const root = mktree(work, `040000 tree ${modules}\tmodules\n`);
      const commit = git("commit-tree", root, "-m", "submodule");
      git("update-ref", "refs/heads/main", commit);
      return true;
    });
    expect(await buildKitTool(k).run(ctx, { module: "mine" })).toMatchObject({ kind: "refused", code: "not_movable" });
  });
});
