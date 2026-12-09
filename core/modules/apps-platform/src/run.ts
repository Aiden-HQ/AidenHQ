import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { AppName } from "./util.ts";

// `app_run_request`: one-off commands inside a running app (migrations, seeds, backfills): `npm run <script>` from the app's
// package.json, argv only (no shell). It is a destructive write, so the AI reviewer decides it first (the reason and the task
// are what it reads); only the app's owner may ask. The launcher runs it in the running generation.

const Args = z.strictObject({
  name: AppName,
  script: z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,63}$/, "a package.json script name, lowercase letters, digits, ':', '_', '-'"),
  gen: z.number().int().positive(),
  reason: z.string().max(1000),
  task: z.string().max(64),
});
const Done = z.object({ exitCode: z.number().nullable(), timedOut: z.boolean(), output: z.string() });
// A reply stays small: the end of the output is the part that says how it finished.
const OUT_MAX = 5000;
const tail = (r: z.infer<typeof Done>) => ({ ...r, output: r.output.length > OUT_MAX ? `(earlier output cut)\n${r.output.slice(-OUT_MAX)}` : r.output });
const Running = z.object({ running: z.literal(true), handle: z.string(), app: z.string(), script: z.string(), started_at: z.string() });

export async function runRequest(input: unknown, ctx: HostApi): Promise<unknown> {
  // Bad arguments are an answer, never an unknown write: nothing ran.
  const p = Args.safeParse(input);
  if (!p.success) return { ok: false, error: `app_run_request: ${p.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}` };
  const a = p.data;
  const got = await ctx.host("apps.exec", { name: a.name, script: a.script, gen: a.gen });
  const no = z.object({ refused: z.string() }).safeParse(got);
  if (no.success) return { ok: false, error: `refused: ${no.data.refused}` };
  const live = Running.safeParse(got);
  if (live.success) return { ok: true, status: "running", app: a.name, script: a.script, task: a.task, handle: live.data.handle, started_at: live.data.started_at, next: "the command is still running: app_run_result with this handle waits for it, until it has finished" };
  const r = Done.parse(got);
  return { ok: r.exitCode === 0, app: a.name, script: a.script, task: a.task, ...tail(r) };
}

const ResultArgs = z.strictObject({ name: AppName, handle: z.string().regex(/^run_[0-9a-f]{16}$/, "the run handle (run_…) app_run_request returned") });
/** `app_run_result`: waits (up to one call's limit) for a run `app_run_request` left running, and returns its result when it has finished. */
export async function runResult(input: unknown, ctx: HostApi): Promise<unknown> {
  const p = ResultArgs.safeParse(input);
  if (!p.success) return { ok: false, error: `app_run_result: ${p.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}` };
  const got = await ctx.host("apps.exec_result", { name: p.data.name, handle: p.data.handle });
  const no = z.object({ refused: z.string() }).safeParse(got);
  if (no.success) return { ok: false, error: `refused: ${no.data.refused}` };
  const live = Running.safeParse(got);
  if (live.success) return { ok: true, status: "running", app: live.data.app, script: live.data.script, handle: live.data.handle, started_at: live.data.started_at, next: "still running: call app_run_result again" };
  const r = Done.parse(got);
  return { ok: r.exitCode === 0, status: "finished", app: p.data.name, handle: p.data.handle, ...tail(r) };
}
