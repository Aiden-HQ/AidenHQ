import { defineModule, type HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// A tagged run's results once it finished, so a later call acknowledges what one that outlived its deadline attempted.
const finished = new Map<string, unknown[]>();

// Runs each step and records its result or its error, so a test sees what the kernel allowed.
async function run(input: unknown, ctx: HostApi) {
  const steps = isMap(input) && Array.isArray(input.steps) ? input.steps.filter(isMap) : [];
  const out: unknown[] = [];
  const frames: unknown[] = [];
  for (const s of steps) {
    try {
      if (isMap(s.stream)) {
        // A named stream's frames are recorded with its name, so a test sees which stream each came on.
        const name = typeof s.stream.name === "string" ? s.stream.name : undefined;
        await ctx.stream.open(s.stream as never, (f) => frames.push(name === undefined ? f : { stream: name, frame: f }));
      } else if ("send" in s) await ctx.stream.send(s.send, typeof s.name === "string" ? s.name : undefined);
      // Waits until `frames` frames have arrived, then records them all.
      else if (typeof s.frames === "number") {
        const until = Date.now() + 5_000;
        while (frames.length < s.frames && Date.now() < until) await Bun.sleep(10);
        out.push({ frames: frames.splice(0) });
      } else if (typeof s.sleep === "number") await Bun.sleep(s.sleep);
      else if (typeof s.recall === "string") out.push({ recalled: finished.get(s.recall) ?? null });
      else if (Array.isArray(s.tx)) {
        const stmts = s.tx.filter(isMap);
        out.push(await ctx.db.tx(async (q) => {
          for (const t of stmts) await q.query(String(t.sql), Array.isArray(t.params) ? t.params : []);
          return "committed";
        }));
      } else if (s.wait === "abort") out.push(await new Promise((r) => ctx.call.signal.addEventListener("abort", () => r("aborted"))));
      else out.push({ ok: await ctx.host(String(s.fn), s.args ?? {}) });
    } catch (err) {
      out.push({ error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (isMap(input) && typeof input.tag === "string") finished.set(input.tag, out);
  return out;
}

export default defineModule({
  tools: { probe: { run, peek: (input) => ({ peeked: input }), hidden: () => "hidden", guarded: () => "guarded", forward: () => "forwarded" } },
  hooks: { args: run },
  // A source invocation: the same host calls, run as the module's own source.
  ops: { source: (_rest, input, ctx) => run(input, ctx) },
});
