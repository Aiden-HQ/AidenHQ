import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ShellRun } from "../../launcher/protocol.ts";
import { SandboxId, type WorkspaceId } from "../kinds/index.ts";
import { view as memoryView } from "../memory/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptCtx } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { contextTar } from "./reconcile.ts";

// An agent's shell (ADR 0024): one box per run, booted when the run starts so it is up by the first command, stopped when
// the run ends or sits idle. Its files are the agent's skills, its memory and the task's files, read-only at /aidenhq-in;
// /workspace is its own scratch. It holds no write credential: every write stays a typed, gated tool.

export type ShellOut = ShellRun;
export type ShellPort = {
  /** Starts the run's box if it has none (idempotent); the first command waits for it. */
  boot(a: AttemptCtx): void;
  exec(a: AttemptCtx, cmd: string, timeoutS: number): Promise<ShellOut>;
  /** The run ended: its box stops. */
  end(a: AttemptCtx): Promise<void>;
};
export type ShellDeps = {
  store: Store;
  launcher: LauncherClient;
  skillDir(ws: WorkspaceId, id: string): string | undefined;
  // The reconciler, woken so a new or stopped box moves now.
  wake(): void;
  now(): Date;
};

// An idle box stops this long after its last command ends.
export const SHELL_IDLE_MS = 15 * 60_000;
// How long a command waits for its box to come up before it fails.
const BOOT_WAIT_MS = 90_000;
const POLL_MS = 100;
const MEMORY_FILE = "memory.md";

type Box = { ws: WorkspaceId; id: SandboxId };
const keyOf = (a: AttemptCtx) => `${a.ws}:${a.attempt}`;

export function agentShell(d: ShellDeps): ShellPort {
  const boxes = new Map<string, Promise<Box>>();

  async function start(a: AttemptCtx): Promise<Box> {
    // A fresh id per box: a run that comes back after a restart gets a new one rather than adopting a box whose scratch it never saw.
    const id = SandboxId.parse(`sh_${createHash("sha256").update(`${a.ws}:${a.attempt}:${randomBytes(8).toString("hex")}`).digest("hex").slice(0, 32)}`);
    const { skills, memory, files } = await d.store.tx(async (tx) => {
      const agent = await tx.query("select skills from core.agents where workspace_id = $1 and id = $2", [a.ws, a.agent]);
      const att = await tx.query("select name, bytes from core.attachments where workspace_id = $1 and task_id = $2 order by name, id", [a.ws, a.task]);
      return {
        skills: z.array(z.string()).parse(agent.rows[0]?.skills ?? []),
        memory: await memoryView(tx, a.ws, a.agent),
        files: att.rows.map((r) => ({ name: z.string().parse(r.name), bytes: new Uint8Array(z.instanceof(Buffer).parse(r.bytes)) })),
      };
    });
    const named: Record<string, string | Uint8Array> = { [MEMORY_FILE]: memory ? `${memory}\n` : "" };
    // A file's own name, made safe as one path segment; two of one name keep both.
    const seen = new Set<string>();
    for (const f of files) {
      let name = f.name.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "_").slice(0, 120) || "file";
      for (let n = 2; seen.has(name); n++) name = `${n}-${name}`;
      seen.add(name);
      named[`task/${name}`] = f.bytes;
    }
    // The files go first: the launcher binds the run's folder when the box starts.
    await d.launcher.context(id, await contextTar(skills, (s) => d.skillDir(a.ws, s), named));
    await d.store.tx(async (tx) => {
      await tx.query("insert into core.sandboxes (workspace_id, id, kind, agent_id, task_id, spec, deadline_at) values ($1, $2, 'shell', $3, $4, '{}', $5)", [a.ws, id, a.agent, a.task, new Date(d.now().getTime() + SHELL_IDLE_MS)]);
      await tx.query("select pg_notify('sandbox', $1)", [id]);
    });
    d.wake();
    return { ws: a.ws, id };
  }

  const boxOf = (a: AttemptCtx): Promise<Box> => {
    const k = keyOf(a);
    let b = boxes.get(k);
    if (!b) {
      b = start(a);
      boxes.set(k, b);
      // A failed boot is not kept: the next command tries again.
      b.catch(() => boxes.get(k) === b && boxes.delete(k));
    }
    return b;
  };

  const stateOf = async (b: Box) => z.string().optional().parse((await d.store.pool.query("select state from core.sandboxes where workspace_id = $1 and id = $2", [b.ws, b.id])).rows[0]?.state);

  return {
    boot: (a) => void boxOf(a).catch(() => undefined),
    async exec(a, cmd, timeoutS) {
      const timeoutMs = timeoutS * 1000;
      for (let fresh = 0; ; fresh++) {
        const b = await boxOf(a);
        // The idle stop counts from this command's end at the latest.
        await d.store.pool.query("update core.sandboxes set deadline_at = greatest(deadline_at, $3) where workspace_id = $1 and id = $2", [b.ws, b.id, new Date(d.now().getTime() + timeoutMs + SHELL_IDLE_MS)]);
        const until = Date.now() + BOOT_WAIT_MS;
        for (;;) {
          const r = await d.launcher.shell(b.id, { gen: 1, cmd, timeoutMs });
          if (!("notRunning" in r)) return r;
          const state = await stateOf(b);
          // The box ended (an idle stop, a lost container): the run gets a new one, once.
          if (state !== "launching" && state !== "running") break;
          if (Date.now() > until) throw new Error(`the shell did not start within ${BOOT_WAIT_MS / 1000} s`);
          await Bun.sleep(POLL_MS);
        }
        boxes.delete(keyOf(a));
        if (fresh > 0) throw new Error("the shell stopped and could not be started again");
      }
    },
    async end(a) {
      const b = boxes.get(keyOf(a));
      if (!b) return;
      boxes.delete(keyOf(a));
      const box = await b.catch(() => undefined);
      if (!box) return;
      await d.store.pool.query("update core.sandboxes set stop_reason = 'closed', updated_at = now() where workspace_id = $1 and id = $2 and state in ('launching', 'running') and stop_reason is null", [box.ws, box.id]);
      d.wake();
    },
  };
}
