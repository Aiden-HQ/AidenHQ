// The coding eval's session runner, run on a throwaway Linux VM (README.md). For each arm it starts the real kernel on a
// fresh database, the real launcher and the real computer image, and gives every item its own bare repo cut at the item's
// base (`local/<id>`), so the session sees nothing past it. A scripted parent calls `code_session` once per item; nothing is pushed.
// Output: `<out>/<arm>.json`, one record per item (status, cost, wall time, startup timing, the candidate diff). The OpenRouter key is read
// from stdin and held in memory only.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { type CodeResult, codeHostFor, launcherClient, localCodeHost } from "../../src/sandbox/index.ts";
import { OPENROUTER_PICKS } from "../../src/models/index.ts";
import { grant } from "../../src/work/index.ts";
import { world } from "../../test/fixture.ts";
import { until } from "../../test/until.ts";
import { evalModels } from "../run.ts";
import { SetFile, type Item } from "./build-set.ts";
import { startup, type Startup } from "./startup.ts";
import { handbook, loopArm } from "./loop/arm.ts";
import type { AttemptBody } from "../../src/work/index.ts";

// `loop`: our own loop with the agent shell and file tools in front of the session box (loop/arm.ts), run on the loop image.
export const ARMS = ["codex", "claude", "pi", "loop"] as const;
export type Arm = (typeof ARMS)[number];
export type ItemRun = {
  id: string;
  // An arm label (the report and the grader take any).
  arm: string;
  status: string;
  commits: number;
  diffstat: { files: number; added: number; removed: number };
  costUsd: number;
  wallMs: number;
  relaunches: number;
  why: string | null;
  // Null for a relaunched session (startup.ts).
  startup: Startup | null;
  diff: string;
};

const sh = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...(cwd ? { cwd } : {}) }).trim();
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
const KEY_FILE = "launcher-key-0123456789-0123456789";

/** One bare repo per item with only the item's base: its history and nothing after. */
function cut(mirror: string, dir: string, item: Item): string {
  const name = item.id.toLowerCase();
  const bare = join(dir, `${name}.git`);
  sh("git", ["init", "-q", "--bare", "-b", "main", bare]);
  sh("git", ["fetch", "-q", "--no-tags", mirror, item.base], bare);
  sh("git", ["update-ref", "refs/heads/main", item.base], bare);
  return `local/${name}`;
}

export async function runArm(o: { run: string; arm: Arm; items: Item[]; mirror: string; image: string; key: string; concurrency: number; timeoutMin: number; out: string }): Promise<ItemRun[]> {
  const work = mkdtempSync(join(tmpdir(), "coding-eval-"));
  const state = join(work, "launcher");
  const repos = join(work, "repos", "local");
  mkdirSync(state, { recursive: true });
  mkdirSync(repos, { recursive: true });
  writeFileSync(join(state, "key"), KEY_FILE);
  const mirror = resolve(o.mirror);
  const names = new Map(o.items.map((i) => [i.id, cut(mirror, repos, i)]));
  const [kernelPort, controlPort] = [await freePort(), await freePort()];
  const launcher = Bun.spawn(["bun", "launcher/main.ts"], {
    cwd: join(import.meta.dirname, "../.."),
    env: { ...process.env, LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: `http://127.0.0.1:${kernelPort}`, LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`, SANDBOX_RUNTIME: process.env.SANDBOX_RUNTIME ?? "runsc" },
    stdout: "ignore",
    stderr: "inherit",
  });
  const models = await evalModels({ key: o.key, cacheDir: join(work, "cache") }, "coding");
  const price = (id: string) => {
    const c = models.catalog();
    return c === "cold" ? "cold" : (c.models.find((m) => m.id === id) ?? "unlisted");
  };
  const model = OPENROUTER_PICKS.default;
  // The loop arm's scripted box parents; its engineers run the loop.
  const scripted = new Map<string, AttemptBody>();
  const ended = new Set<string>();
  const held: { q?: (sql: string, p?: unknown[]) => Promise<Record<string, unknown>[]> } = {};
  const client = launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY_FILE });
  const loop = o.arm === "loop" ? loopArm({ models, client, state, q: () => held.q ?? (() => Promise.reject(new Error("no world yet"))), scripted, onEnd: (a) => void ended.add(a) }) : undefined;
  const x = await world({
    ...(loop ? { loop: loop.world } : {}),
    http: { port: kernelPort },
    limits: { dayUsd: 1000, monthUsd: 5000, taskUsd: 20 },
    trueUp: (gen) => models.trueUp(gen),
    sandbox: {
      launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => KEY_FILE, boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(repos) }),
      dataDir: mkdtempSync(join(work, "kernel-")),
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => [] },
      publish: { instanceRepo: () => undefined, productRepo: () => undefined, platform: () => false, securityPrs: () => undefined },
      price,
      openrouterKey: () => o.key,
      image: () => o.image,
      computersMax: () => o.concurrency,
      backstopMs: 1000,
      // The arm under test: the same model and effort for both.
      // The loop arm's box runs the hold harness (its image's AIDENHQ_HARNESS_MODULE) under the codex name.
      harness: () => ({ harness: o.arm === "loop" ? "codex" : o.arm, model: model.model, effort: model.effort, models: [model.model], provider: "openrouter" }),
    },
  });
  held.q = x.q;
  try {
    await until("the launcher", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
    // A model call before the price list loads is refused (prices_loading) and would count as harness pre-call time.
    await until("the model price list", async () => price(model.model) !== "cold", 120_000);
    const got = new Map<string, CodeResult | { kind: "refused"; why: string }>();
    const calledAt = new Map<string, number>();
    const tasks = new Map<string, string>();
    const engineers = new Map<string, string>();
    const start = async (item: Item) => {
      const agent = await x.agent(`e-${item.id.toLowerCase()}`);
      await x.tx((t) => grant(t, agent, "code", "code_session"));
      if (!loop) {
        x.bodies.set(agent, body(item));
        tasks.set(item.id, await x.task(agent));
        return;
      }
      // The box parent starts the session and waits for it; the engineer, started at the same moment, works in it through the loop.
      scripted.set(agent, body(item));
      const box = await x.task(agent);
      tasks.set(item.id, box);
      const eng = await x.agent(`l-${item.id.toLowerCase()}`);
      await x.q("update core.agents set handbook = $2 where id = $1", [eng, handbook(readFileSync(join(import.meta.dirname, "../../image/preamble.md"), "utf8"))]);
      await x.tx(async (t) => {
        await grant(t, eng, "core", "file_write");
        await grant(t, eng, "core", "file_edit");
      });
      loop.bind(eng, box);
      engineers.set(item.id, eng);
      calledAt.set(item.id, Date.now());
      await x.task(eng, { title: `Task ${item.identifier}`, body: item.brief });
    };
    // The per-item agent body: a scripted parent that calls `code_session` once.
    const body = (item: Item): Parameters<typeof x.bodies.set>[1] => async (ctx) => {
      const code = x.core.sandbox?.code;
      if (!code) throw new Error("no sandbox wired");
      // A body replays from the top after its wait: the call time is the first run's.
      if (!loop && !calledAt.has(item.id)) calledAt.set(item.id, Date.now());
      got.set(item.id, await code.run(ctx, "s1", { repo: names.get(item.id) ?? "", branch: `eval/${item.id.toLowerCase()}`, prompt: loop ? "(the loop drives this session)" : item.brief, timeoutMin: o.timeoutMin }));
      return {};
    };
    // A session's deadline starts when its launch is recorded, so an item is submitted only when a slot is free: every item gets the whole budget.
    let next = 0;
    const inflight = () => tasks.size - got.size;
    while (next < o.items.length || inflight() > 0) {
      const item = o.items[next];
      if (item && inflight() < o.concurrency) {
        next++;
        await start(item);
        continue;
      }
      const before = got.size;
      await until("a session collected", async () => got.size > before || undefined, (o.timeoutMin + 30) * 60_000);
    }
    const out: ItemRun[] = [];
    for (const item of o.items) {
      const r = got.get(item.id);
      const [row] = await x.q("select id, started_at, ended_at, relaunches, result from core.sandboxes where task_id = $1 order by created_at limit 1", [tasks.get(item.id)]);
      const wallMs = row?.started_at && row?.ended_at ? new Date(row.ended_at).getTime() - new Date(row.started_at).getTime() : 0;
      const callAt = calledAt.get(item.id);
      const eng = engineers.get(item.id);
      // The loop arm's own model spend and its first model and tool call; the box's timing is the session's as for any arm.
      const loopSpend = eng ? await x.q("select coalesce(sum(s.cost_usd), 0)::float8 as usd, min(s.at) as first from core.spend s join core.attempts t on t.id = s.attempt_id where t.agent_id = $1", [eng]) : [];
      const loopUsd = Number(loopSpend[0]?.usd ?? 0);
      const firstModel = loopSpend[0]?.first ? new Date(String(loopSpend[0].first)).getTime() : undefined;
      const firstTool = eng ? loop?.firstTool(eng) : undefined;
      const boxTiming = row?.id ? await startup(x.q, { state, id: String(row.id), ...(callAt === undefined || loop ? {} : { callAt }) }) : null;
      const timing = loop && callAt !== undefined && boxTiming ? { ...boxTiming, toModelMs: firstModel === undefined ? null : firstModel - callAt, toToolMs: firstTool === undefined ? null : firstTool - callAt } : boxTiming;
      if (!r || "kind" in r) {
        out.push({ id: item.id, arm: o.arm, status: "refused", commits: 0, diffstat: { files: 0, added: 0, removed: 0 }, costUsd: 0, wallMs, relaunches: 0, why: r ? r.why : "no result", startup: timing, diff: "" });
        continue;
      }
      out.push({ id: item.id, arm: o.arm, status: r.status, commits: r.commits, diffstat: r.diffstat, costUsd: r.costUsd + loopUsd, wallMs, relaunches: r.relaunches, why: z.object({ why: z.string() }).safeParse(row?.result).data?.why ?? null, startup: timing, diff: await candidateDiff(client, z.string().parse(row?.id), item.base, join(repos, `${item.id.toLowerCase()}.git`)) });
    }
    mkdirSync(o.out, { recursive: true });
    writeFileSync(join(o.out, `${o.arm}.json`), JSON.stringify({ run: o.run, records: out }), { mode: 0o600 });
    return out;
  } finally {
    await x.close();
    models.close();
    launcher.kill();
    for (const c of sh("docker", ["ps", "-aq", "--filter", `ancestor=${o.image}`]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", "-v", c]);
  }
}

// The session's last checkpoint holds its work as a bundle (the worktree ref includes what was never committed): its diff
// against the base is the candidate. The work is judged whether or not the session committed it.
async function candidateDiff(client: ReturnType<typeof launcherClient>, run: string, base: string, repo: string): Promise<string> {
  const result = await client.result(run);
  const n = result?.checkpoint?.n;
  if (!n) return "";
  const bundle = await client.file(run, `checkpoint/${n}/state.bundle`, 256 * 1024 * 1024);
  if (!bundle) return "";
  const dir = mkdtempSync(join(tmpdir(), "candidate-"));
  writeFileSync(join(dir, "state.bundle"), bundle);
  // A copy of the item's repo, which holds the bundle's prerequisite (the base).
  const bare = join(dir, "r.git");
  sh("git", ["clone", "-q", "--bare", repo, bare]);
  sh("git", ["fetch", "-q", join(dir, "state.bundle"), "+refs/aidenhq/ckpt/worktree:refs/w"], bare);
  return sh("git", ["diff", "--no-color", base, "refs/w"], bare);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      set: { type: "string" },
      split: { type: "string", default: "dev" },
      arms: { type: "string", default: "codex,claude" },
      only: { type: "string" },
      mirror: { type: "string" },
      image: { type: "string" },
      // The loop arm's image: the computer image with the hold harness (loop/Dockerfile).
      "loop-image": { type: "string" },
      out: { type: "string" },
      concurrency: { type: "string", default: "8" },
      "timeout-min": { type: "string", default: "25" },
    },
  });
  if (!values.set || !values.mirror || !values.image || !values.out) throw new Error("--set --mirror --image --out are required");
  const key = (await Bun.stdin.text()).split("\n")[0]?.trim() ?? "";
  if (!key) throw new Error("the OpenRouter eval key comes on stdin");
  const only = values.only?.split(",");
  const set = SetFile.parse(JSON.parse(readFileSync(values.set, "utf8")));
  const items = set.items.filter((i) => i.split === values.split && (!only || only.includes(i.id)));
  // The arms alternate item by item inside one run's window only through the shared clock; each arm is one pass.
  // One id for every arm file of this invocation: the report refuses files from different runs.
  const run = randomUUID();
  for (const arm of (values.arms ?? "").split(",")) {
    if (!ARMS.includes(arm as Arm)) throw new Error(`unknown arm ${arm}`);
    if (arm === "loop" && !values["loop-image"]) throw new Error("the loop arm needs --loop-image");
    const recs = await runArm({ run, arm: arm as Arm, items, mirror: values.mirror, image: arm === "loop" ? (values["loop-image"] ?? "") : values.image, key, concurrency: Number(values.concurrency), timeoutMin: Number(values["timeout-min"]), out: values.out });
    console.log(`${arm}: ${recs.length} items, statuses ${JSON.stringify(Object.fromEntries([...new Set(recs.map((r) => r.status))].map((s) => [s, recs.filter((r) => r.status === s).length])))}`);
  }
  process.exit(0);
}
