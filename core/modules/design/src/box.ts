// Design's box ops, asked from a UI review's coding session through the kernel, as the attempt that holds it:
//   login          (`ui-review login supplied`) the app's supplied login (secret ui_logins), for its own running pass only. The
//                  pass is matched on the kernel's record of the asking attempt, so only the agent and task that started the
//                  pass's run get it, while it holds the app's slot, at a depth that signs in. The answer names the entry for
//                  the kernel to release: this module never holds the login.
//   evidence-put   design_evidence_put from the box: files onto a running run of the same agent.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { PASS_MS, putEvidence } from "./store.ts";
import { appsOf } from "./subscriber.ts";
import { Inputs } from "./tools.ts";

const Body = z.object({ app: z.string().min(1).max(40) });
type Answer = { refused: string } | { answer: Record<string, unknown> } | { release: { secret: "ui_logins"; key: string } };
const bodyOf = (input: unknown) => (typeof input === "object" && input !== null && "body" in input ? input.body : undefined);

export async function boxOp(op: string, input: unknown, ctx: HostApi): Promise<Answer> {
  const ref = ctx.call.ref;
  if (!ref) return { refused: `${op.slice(0, 40)} is for a session's box` };
  if (op === "evidence-put") {
    const a = Inputs.design_evidence_put.safeParse(bodyOf(input));
    if (!a.success) return { refused: "send { run, files: [{ name, data (base64) }] }" };
    try {
      return { answer: await putEvidence(ctx.db.query, a.data.run, ref.agent, a.data.files) };
    } catch (e) {
      return { refused: e instanceof Error ? e.message.slice(0, 300) : "refused" };
    }
  }
  if (op !== "login") return { refused: `design has no job tool ${op.slice(0, 40)}` };
  const asked = Body.safeParse(bodyOf(input));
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
  if (!run) return { refused: `this session isn't ${app.name}'s running pass` };
  if (run.depth === "scan") return { refused: `pass ${String(run.id)} is a scan: it doesn't sign in` };
  return { release: { secret: "ui_logins", key: app.name } };
}
