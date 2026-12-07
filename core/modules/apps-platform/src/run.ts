import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { AppName } from "./util.ts";

// `app_run_request`: one-off commands inside a running app (migrations, seeds, backfills): `npm run <script>` from the app's
// package.json, argv only (no shell). It is a destructive write, so the AI reviewer decides it first (the reason and the task
// are what it reads); only the app's owner may ask. The launcher runs it in the running generation.

const Args = z.strictObject({
  name: AppName,
  script: z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,63}$/, "a package.json script name, lowercase letters, digits, ':', '_', '-'"),
  reason: z.string().max(1000),
  task: z.string().max(64),
  service: z.string().optional(),
});
const Done = z.object({ exitCode: z.number().nullable(), timedOut: z.boolean(), output: z.string() });

export async function runRequest(input: unknown, ctx: HostApi): Promise<unknown> {
  // Bad arguments are an answer, never an unknown write: nothing ran.
  const p = Args.safeParse(input);
  if (!p.success) return { ok: false, error: `app_run_request: ${p.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}` };
  const a = p.data;
  const got = await ctx.host("apps.exec", { name: a.name, script: a.script, ...(a.service ? { service: a.service } : {}) });
  const no = z.object({ refused: z.string() }).safeParse(got);
  if (no.success) return { ok: false, error: no.data.refused };
  const r = Done.parse(got);
  return { ok: r.exitCode === 0, app: a.name, script: a.script, task: a.task, ...r };
}
