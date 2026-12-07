// The coding eval's `loop` arm (eval only): the Engineer as our own loop agent with the agent shell and the file tools, working in
// its session's computer. The session box runs the hold harness (hold-harness.ts): it syncs the repo, runs setup and services as
// for any harness, then waits. The loop's shell sends each command into that box (`POST /runs/:id/shell`, in /workspace/repo).
// When the loop's run ends, DONE is written in the box and the runner checkpoints and gathers the declared evidence as usual,
// so the item is graded on the same `done` status as the harness arms.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createLoop, loadPrompts, PROMPTS_DIR } from "../../../src/loop/index.ts";
import type { AgentId, TaskId } from "../../../src/kinds/index.ts";
import type { Models } from "../../../src/models/index.ts";
import type { LauncherClient, ShellPort } from "../../../src/sandbox/index.ts";
import type { AttemptBody } from "../../../src/work/index.ts";
import type { WorldOpts } from "../../../test/fixture.ts";
import { DONE } from "./hold-harness.ts";

const HARNESS_READY = "harness ready";
const READY_WAIT_MS = 30 * 60_000;

/** The world's `loop` option and the session shell for the loop arm; `bind` ties an engineer agent to its item's box task. */
export function loopArm(o: { models: Models; client: LauncherClient; state: string; q: () => (sql: string, p?: unknown[]) => Promise<Record<string, unknown>[]>; scripted: Map<string, AttemptBody>; onEnd(agent: string): void }) {
  const boxTask = new Map<string, TaskId>();
  const firstTool = new Map<string, number>();
  const boxOf = async (agent: string) => {
    const task = boxTask.get(agent);
    if (!task) throw new Error(`no session for ${agent}`);
    for (const until = Date.now() + READY_WAIT_MS; Date.now() < until; await Bun.sleep(500)) {
      const [row] = await o.q()("select id, gen, state from core.sandboxes where task_id = $1 and kind = 'session' order by created_at desc limit 1", [task]);
      if (row && row.state === "running") {
        const id = z.string().parse(row.id), gen = z.number().parse(row.gen);
        let progress = "";
        try {
          progress = readFileSync(join(o.state, "runs", id, "out", `g${gen}`, "progress.jsonl"), "utf8");
        } catch {
          // ignore: not written yet
        }
        if (progress.includes(`"${HARNESS_READY}"`)) return { id, gen };
      }
      if (row && row.state !== "launching" && row.state !== "running") throw new Error(`the session ended (${String(row.state)}) before the loop finished`);
    }
    throw new Error("the session did not get ready");
  };
  const shell: ShellPort = {
    boot: () => undefined,
    end: async () => undefined,
    async exec(a, cmd, timeoutS) {
      if (!firstTool.has(a.agent)) firstTool.set(a.agent, Date.now());
      const b = await boxOf(a.agent);
      const r = await o.client.shell(b.id, { gen: b.gen, cmd, timeoutMs: timeoutS * 1000 });
      if ("notRunning" in r) throw new Error(`the session is not running: ${r.notRunning}`);
      return r;
    },
  };
  const loop = createLoop({
    models: o.models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => new Map(),
    facts: () => ({ ownerName: "Owner", timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [] }),
    modules: () => [],
    attests: () => false,
    now: () => new Date(),
    log: () => undefined,
    heartbeatMs: 10_000,
    ackAfterMs: 3_600_000,
  });
  const world: NonNullable<WorldOpts["loop"]> = (x) => {
    const built = loop.build({ ...x, shell: { port: shell, on: () => true } });
    return {
      ...built,
      body: async (a) => {
        const scripted = o.scripted.get(a.agent);
        if (scripted) return scripted(a);
        const r = await built.body(a);
        // The run ended: its box gathers the evidence at the last commit.
        const b = await boxOf(a.agent).catch(() => undefined);
        if (b) await o.client.shell(b.id, { gen: b.gen, cmd: `printf '%s' ${JSON.stringify(Buffer.from(r.reply ?? "").toString("base64"))} | base64 -d > ${DONE}`, timeoutMs: 30_000 }).catch(() => undefined);
        o.onEnd(a.agent);
        return r;
      },
    };
  };
  return {
    world,
    bind: (agent: AgentId, task: TaskId) => void boxTask.set(agent, task),
    firstTool: (agent: string) => firstTool.get(agent),
  };
}

/** The engineer's handbook: what a harness in the box is told (image/preamble.md), for the loop in front of the same box. */
export const handbook = (preamble: string) =>
  `${preamble}\n\nYou work through your shell tool, which runs in that computer with /workspace/repo as its working folder, and the file tools (file_write, file_edit), whose relative paths start there. Commit with git in the shell. When the work is committed, end with a short summary of what you changed.`;
