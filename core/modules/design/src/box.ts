// Design's box ops, asked from a UI review's coding session through the kernel, as the attempt that holds it:
//   login          (`ui-review login supplied`) the app's supplied login (secret ui_logins), for its own running pass only. The
//                  pass is matched on the kernel's record of the asking attempt: the task the subscriber filed for the pass
//                  (its marker, on a task the system filed) whose agent started the pass's run, while it holds the app's slot,
//                  at a depth that signs in. The answer names the entry for the kernel to release: this module never holds it.
//   evidence-put   design_evidence_put from the box: files onto a running run of the same agent and task.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { PASS_MS, putEvidence } from "./store.ts";
import { appsOf } from "./subscriber.ts";
import { Inputs } from "./tools.ts";

// Off until the kernel or the toolkit signs in itself and hands the box only cookies: a password in a box is within the
// session model's reach. Turning it on is this line.
const SUPPLIED_LOGINS = false;
const Body = z.object({ app: z.string().min(1).max(40) });
type Answer = { refused: string } | { answer: Record<string, unknown> } | { release: { secret: "ui_logins"; key: string } };
const Input = z.object({ body: z.unknown(), task: z.object({ markers: z.array(z.string()) }) });

export async function boxOp(op: string, input: unknown, ctx: HostApi): Promise<Answer> {
  const ref = ctx.call.ref;
  if (!ref) return { refused: `${op.slice(0, 40)} is for a session's box` };
  const given = Input.parse(input);
  if (op === "evidence-put") {
    const a = Inputs.design_evidence_put.safeParse(given.body);
    if (!a.success) return { refused: "send { run, files: [{ name, data (base64) }] }" };
    const mine = await ctx.db.query("select 1 from runs where id = $1 and task = $2", [a.data.run, ref.task]);
    if (!mine.rowCount) return { refused: `run ${a.data.run.slice(0, 60)} isn't this task's` };
    try {
      return { answer: await putEvidence(ctx.db.query, a.data.run, ref.agent, a.data.files) };
    } catch (e) {
      return { refused: e instanceof Error ? e.message.slice(0, 300) : "refused" };
    }
  }
  if (op !== "login") return { refused: `design has no job tool ${op.slice(0, 40)}` };
  if (!SUPPLIED_LOGINS) return { refused: "supplied logins are saved but not used yet: review the app signed out" };
  const asked = Body.safeParse(given.body);
  if (!asked.success) return { refused: "send { app }" };
  const app = (await appsOf(ctx)).find((a) => a.name === asked.data.app);
  if (!app) return { refused: `no app ${asked.data.app} is under UI testing` };
  if (app.aidenhq_app === true) return { refused: `${app.name} is an AidenHQ app: it is never signed in with a supplied login (look at it read-only with app_view)` };
  const run = (
    await ctx.db.query(
      "select id, depth from runs where kind = 'pass' and slot = 1 and status = 'running' and app = $1 and agent = $2 and task = $3 and started > now() - ($4 || ' milliseconds')::interval",
      [app.name, ref.agent, ref.task, String(PASS_MS)],
    )
  ).rows[0];
  if (!run || !given.task.markers.includes(`design:pass:${app.name}:${String(run.id)}`)) return { refused: `this session isn't ${app.name}'s running pass` };
  if (run.depth === "scan") return { refused: `pass ${String(run.id)} is a scan: it doesn't sign in` };
  return { release: { secret: "ui_logins", key: app.name } };
}
