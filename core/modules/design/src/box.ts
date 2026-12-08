// Design's box ops, asked from a UI review's coding session through the kernel, as the attempt that holds it:
//   login          (`ui-review login supplied`) a signed-in session with the app's supplied login (secret ui_logins), for its
//                  own running pass only: the kernel signs in with it in a one-shot job and hands the box only the browser's
//                  storage state. This module never holds the login, and the box never sees it.
//   app-session    (`ui-review login aidenhq`) an AidenHQ app's read-only member session, for its own running pass only: the
//                  kernel hands the box a cookie its relay checks on every request.
//   evidence-put   design_evidence_put from the box, under that grant: files onto a running run of the same agent and task.
//   evidence-get   design_image from the box, under that grant, as bytes: any run's file, as the agent's own design_image reads it.
//   evidence-attach  design_evidence_attach: files of this task's run attached to this task by the kernel (the before|after
//                  images a pass's comment shows); no image passes through the model.
// A pass is matched on the kernel's record of the asking attempt: the task this module's subscriber filed for the pass (its
// marker) whose agent started the pass's run, while it holds the app's slot, at a depth that signs in, from a session on the
// app's repo that started at its default branch's head (a coding session on it, or an agent run's computer that brought it; a
// supplied login needs the app to name its repo).
import { z, type HostApi } from "@aidenhq/core-sdk";
import type { App } from "./apps.ts";
import { image, PASS_MS, putEvidence } from "./store.ts";
import { appsOf } from "./subscriber.ts";
import { Inputs } from "./tools.ts";

const Body = z.object({ app: z.string().min(1).max(40) });
const Attach = z.object({ run: z.string().min(1).max(1000), names: z.array(z.string().min(1).max(200)).min(1).max(20) });
const Get = z.object({ run: z.string().min(1).max(1000), name: z.string().min(1).max(200), offset: z.number().int().min(0), length: z.number().int().min(1).max(1_000_000) });
type Answer =
  | { refused: string }
  | { answer: Record<string, unknown>; grant: { connection: "design"; tool: string } }
  | { signin: { secret: "ui_logins"; key: string } }
  | { attach: { name: string; mime: string; data: string }[]; grant: { connection: "design"; tool: string } }
  | { app_session: { app: string } };
const Input = z.object({ body: z.unknown(), task: z.object({ markers: z.array(z.string()) }), session: z.object({ repos: z.array(z.string()), default_base: z.boolean() }), granted: z.array(z.string()) });
type Given = z.infer<typeof Input>;

/** The app this session's pass reviews, or why the session gets no sign-in for it. */
async function passOf(ctx: HostApi, given: Given, name: string): Promise<{ app: App } | { refused: string }> {
  const ref = ctx.call.ref!;
  const app = (await appsOf(ctx)).find((a) => a.name === name);
  if (!app) return { refused: `no app ${name} is under UI testing` };
  const run = (
    await ctx.db.query(
      "select id, depth from runs where kind = 'pass' and slot = 1 and status = 'running' and app = $1 and agent = $2 and task = $3 and started > now() - ($4 || ' milliseconds')::interval",
      [app.name, ref.agent, ref.task, String(PASS_MS)],
    )
  ).rows[0];
  if (!run || !given.task.markers.includes(`design:pass:${app.name}:${String(run.id)}`)) return { refused: `this session isn't ${app.name}'s running pass` };
  if (run.depth === "scan") return { refused: `pass ${String(run.id)} is a scan: it doesn't sign in` };
  // A pass reviews the app's own url or its repo's default branch, never a PR head: its session is on that repo, from that head.
  const repo = app.repo?.toLowerCase();
  if (repo && !given.session.repos.some((r) => r.toLowerCase() === repo)) return { refused: `this computer doesn't hold ${app.name}'s repo ${app.repo}` };
  if (!given.session.default_base) return { refused: "this session didn't start at its repo's default branch: a pass signs in only from there" };
  return { app };
}

export async function boxOp(op: string, input: unknown, ctx: HostApi): Promise<Answer> {
  const ref = ctx.call.ref;
  if (!ref) return { refused: `${op.slice(0, 40)} is for a session's box` };
  const given = Input.parse(input);
  const holds = (tool: string) => given.granted.includes(`design.${tool}`);
  if (op === "evidence-put") {
    if (!holds("design_evidence_put")) return { refused: "this agent may not put evidence (design_evidence_put)" };
    const a = Inputs.design_evidence_put.safeParse(given.body);
    if (!a.success) return { refused: "send { run, files: [{ name, data (base64) }] }" };
    const mine = await ctx.db.query("select 1 from runs where id = $1 and task = $2", [a.data.run, ref.task]);
    if (!mine.rowCount) return { refused: `run ${a.data.run.slice(0, 60)} isn't this task's` };
    try {
      return { answer: await putEvidence(ctx.db.query, a.data.run, ref.agent, a.data.files), grant: { connection: "design", tool: "design_evidence_put" } };
    } catch (e) {
      return { refused: e instanceof Error ? e.message.slice(0, 300) : "refused" };
    }
  }
  if (op === "evidence-get") {
    if (!holds("design_image")) return { refused: "this agent may not read evidence (design_image)" };
    const a = Get.safeParse(given.body);
    if (!a.success) return { refused: "send { run, name, offset, length }" };
    try {
      return { answer: await image(ctx.db.query, a.data.run, a.data.name, { offset: a.data.offset, length: a.data.length }, "bytes"), grant: { connection: "design", tool: "design_image" } };
    } catch (e) {
      return { refused: e instanceof Error ? e.message.slice(0, 300) : "refused" };
    }
  }
  if (op === "evidence-attach") {
    if (!holds("design_evidence_attach")) return { refused: "this agent may not attach evidence (design_evidence_attach)" };
    const a = Attach.safeParse(given.body);
    if (!a.success) return { refused: "send { run, names }" };
    const mine = await ctx.db.query("select 1 from runs where id = $1 and task = $2", [a.data.run, ref.task]);
    if (!mine.rowCount) return { refused: `run ${a.data.run.slice(0, 60)} isn't this task's` };
    try {
      const files = [];
      for (const name of a.data.names) {
        const f = await image(ctx.db.query, a.data.run, name, undefined, "bytes");
        if (!("data" in f)) return { refused: `${name.slice(0, 120)} has no bytes` };
        files.push({ name, mime: f.type, data: f.data });
      }
      return { attach: files, grant: { connection: "design", tool: "design_evidence_attach" } };
    } catch (e) {
      return { refused: e instanceof Error ? e.message.slice(0, 300) : "refused" };
    }
  }
  if (op !== "login" && op !== "app-session") return { refused: `design has no job tool ${op.slice(0, 40)}` };
  const asked = Body.safeParse(given.body);
  if (!asked.success) return { refused: "send { app }" };
  const p = await passOf(ctx, given, asked.data.app);
  if ("refused" in p) return p;
  if (op === "app-session") {
    if (p.app.aidenhq_app !== true) return { refused: `${p.app.name} isn't an AidenHQ app: it signs in with a supplied login or the ladder's other rungs` };
    return { app_session: { app: p.app.name } };
  }
  if (p.app.aidenhq_app === true) return { refused: `${p.app.name} is an AidenHQ app: it signs in through its read-only session (ui-review login aidenhq), never a supplied login` };
  // The browser state goes only to a session on the app's own repo, so an app with none signs in nowhere.
  if (!p.app.repo) return { refused: `${p.app.name} has no repo: its saved login signs in only a pass from a session on the app's repo` };
  return { signin: { secret: "ui_logins", key: p.app.name } };
}
