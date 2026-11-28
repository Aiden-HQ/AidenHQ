// `claude` processes in the claude box, and the one warm slot. Every request gets its own process, which serves that one
// request and exits (its stdin is closed after the one message), so no request's context ever reaches another. A cold one
// starts when the request comes (~2 s to its first token); the warm slot is one process started ahead, at the shape of the
// last function-calling request without a schema of its own (the owner chat's), which answers in well under a second. It
// is taken by the next request of exactly that shape and replaced at once.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { SYSTEM } from "./envelope.ts";

/** What fixes a process at spawn: its model, effort and `--json-schema` (argv), and its output ceiling (its env). */
export type Shape = { model: string; effort?: string; schema?: string; maxOutput: number };
export const shapeKey = (s: Shape) => `${s.model}\u0000${s.effort ?? ""}\u0000${s.schema ?? ""}\u0000${s.maxOutput}`;
/** The env that holds a process to the output the gateway reserved for its call. */
export const claudeEnv = (s: Shape) => ({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(s.maxOutput) });

/** `claude -p` reading one stream-json message: no tools, no MCP, no settings, no session kept; never --bare (it ignores a plan login). */
export function claudeArgv(s: Shape): string[] {
  return [
    "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
    "--system-prompt", SYSTEM, "--model", s.model,
    ...(s.effort ? ["--effort", s.effort] : []),
    ...(s.schema ? ["--json-schema", s.schema] : []),
  ];
}

export type Proc = { child: ChildProcessWithoutNullStreams; at: number; exited: boolean; stderr: string; lines: AsyncIterableIterator<string> };
export function proc(child: ChildProcessWithoutNullStreams, now: number): Proc {
  const p: Proc = { child, at: now, exited: false, stderr: "", lines: createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]() };
  child.on("exit", () => { p.exited = true; });
  // A process that can't start (the box is gone) reports it on stderr and its exit code; a spawn error must never throw here.
  child.on("error", (e) => { p.stderr += e.message; p.exited = true; });
  child.stdin.on("error", () => {});
  child.stderr.on("data", (d) => { if (p.stderr.length < 8192) p.stderr += String(d); });
  return p;
}

/** A warm process older than this is not used (it is replaced): a login refreshed since is read fresh by the next one. */
export const WARM_MAX_MS = 30 * 60_000;

export function createWarm(spawn: (s: Shape) => ChildProcessWithoutNullStreams, now: () => number) {
  let shape: Shape | undefined;
  let slot: (Proc & { key: string }) | undefined;
  const drop = () => { if (slot && !slot.exited) slot.child.kill("SIGKILL"); slot = undefined; };
  return {
    /** The shape the slot keeps warm (learnt from the requests it fits). */
    learn(s: Shape) { if (!shape || shapeKey(s) !== shapeKey(shape)) { shape = s; if (slot && slot.key !== shapeKey(s)) drop(); } },
    /** The warm process, when it fits this shape exactly and is alive and young enough; it is the caller's from now on. */
    take(s: Shape): Proc | undefined {
      if (!slot) return undefined;
      if (slot.exited || now() - slot.at > WARM_MAX_MS) { drop(); return undefined; }
      if (slot.key !== shapeKey(s)) return undefined;
      const p = slot;
      slot = undefined;
      return p;
    },
    /**
     * A process started ahead for the learnt shape, when the slot is empty. Called only after a call on the provider
     * succeeded, so a provider not in use (or a box that is gone) never spawns one.
     */
    fill() {
      if (!shape || (slot && !slot.exited)) return;
      slot = Object.assign(proc(spawn(shape), now()), { key: shapeKey(shape) });
    },
    has: () => Boolean(slot && !slot.exited),
    close: drop,
  };
}
