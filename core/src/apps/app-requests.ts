import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { AgentId, TaskId, type WorkspaceId, OPEN_TASK, log } from "../kinds/index.ts";
import type { Http } from "../http/index.ts";
import { canaryApp, checkTestSession, whoIs, type GateDeps, type ModuleHost } from "../modhost/index.ts";
import { comment, createTask, type WorkDeps } from "../work/index.ts";
import { lockAppThread } from "../store/index.ts";

// What people in an app ask of it. The gate verifies the visitor and
// forwards the request here with its secret; the kernel decides who the visitor is on that app (never the request's body).
//   ask / action  -> the viewer's own thread: a child task of the app's durable task, one per viewer, so viewers never share
//                    conversation context. The message is a comment from the viewer with `external` authority: the loop
//                    renders it as another party's words, fenced. The owning agent answers with `app_request_reply`, which
//                    reaches only that request's viewer.
//   access        -> an open request for the app builder (`app.request`).
//   feedback      -> the app's own intake got something (`app.feedback`).
// The requests themselves live in the apps platform's module (its `requests` table); this file only reaches its worker.

const Kind = z.enum(["ask", "action", "access", "feedback"]);
// `test`: the test user's session token, from the gate's pass door only (app_page_canary's one feedback submission).
const Viewer = z.object({ host: z.string().max(300), email: z.string().max(300).optional(), session: z.string().max(300).optional(), test: z.string().max(200).optional() });
const NewBody = Viewer.extend({
  kind: Kind.optional(),
  text: z.string().max(4000).optional(),
  context: z.string().max(500).optional(),
  action: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/).optional(),
  inputs: z.record(z.string().max(100), z.string().max(4000)).optional(),
  // The page's own id for this one submission: sent again (a lost answer, a restart), it is the same request.
  key: z.string().min(8).max(200).optional(),
});
const OneBody = Viewer.extend({ id: z.string().regex(/^req_[0-9a-f]{12}$/) });
const Made = z.union([z.object({ id: z.string(), status: z.string() }), z.object({ limited: z.string() })]);

const DECL = z.object({ actions: z.array(z.object({ name: z.string(), inputs: z.array(z.string()).default([]), does: z.string() })).optional() });

// The apps platform's worker, invoked outside any attempt as the apps connection: the module holding the `apps_host` power.
async function appsWorker(host: ModuleHost, op: string, input: unknown): Promise<unknown> {
  const m = host.registry.holder("apps_host");
  if (!m) throw new Error("no apps platform is loaded");
  const r = await host.workers.invoke(m.name, `tool:apps.${op}`, input, 30_000, { bound: { connection: "apps", account: "default" } });
  if ("error" in r) throw new Error(r.why);
  return r.value;
}

type AppRequests = { fromGate(req: Request): boolean; gate: GateDeps; host: ModuleHost; work: WorkDeps };

export function mountAppRequests(http: Http, d: AppRequests): void {
  const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const hidden = () => new Response("not found", { status: 404 });
  const ws: WorkspaceId = d.gate.ws;
  // The module that serves the apps platform's data (the one holding the `apps_host` power), invoked outside any attempt.
  const worker = (op: string, input: unknown): Promise<unknown> => appsWorker(d.host, op, input);
  const visitor = async (v: z.infer<typeof Viewer>) => {
    if (v.test !== undefined) {
      // The test user, as its session at the pass door names it: a member of that one app, and only while it may write.
      if (v.email !== undefined || v.session !== undefined) return { status: 400 as const, why: "send host and one of email, session or test" };
      const app = canaryApp(v.host);
      const s = app ? await checkTestSession(d.gate, { token: v.test, app }) : { status: 401 as const };
      if ("status" in s) return { status: 401 as const, why: "no test session" };
      if (s.mode !== "test-write") return { status: 403 as const, why: "blocked by live-app mode" };
      return { ok: { app: s.app, email: s.email, name: "AidenHQ test user", role: "member", test: true } };
    }
    if ((v.email === undefined) === (v.session === undefined)) return { status: 400 as const, why: "send host and one of email or session" };
    const w = await whoIs(d.gate, { host: v.host, ...(v.email !== undefined ? { email: v.email } : {}), ...(v.session !== undefined ? { session: v.session } : {}) });
    return "status" in w ? w : { ok: { ...w, test: false } };
  };

  // The viewer's thread: the app's durable task (once), then this viewer's child of it (once), found by marker and made again
  // only when the last one was closed (a comment on a closed task wakes nobody). One lock per app serialises both lookups, so
  // two first messages make one parent. The viewer is named by the lowercase email the gate verified. Both tasks are made quiet (no first input): only an accepted
  // request's comment wakes the owner, so a refused or racing request never schedules work.
  async function thread(app: string, owner: string, viewer: { email: string; name: string }): Promise<TaskId> {
    return d.gate.store.tx(async (tx) => {
      const w = { ...d.work, tx, ws };
      const agent = (await tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [ws, owner])).rows[0];
      if (!agent) throw new Error(`app ${app}'s owner agent ${owner} is not available`);
      const assignee = { agent: AgentId.parse(agent.id) };
      await lockAppThread(tx, ws, app);
      // Only a task still assigned to the app's current owner is reused: after a transfer the old owner's threads are left behind
      // and a new one is made, so the message reaches the agent that now answers for the app.
      const live = async (marker: string) => {
        const r = (await tx.query(`select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2 and t.assignee_agent_id = $3 and ${OPEN_TASK("t")} order by t.number desc limit 1`, [ws, marker, assignee.agent])).rows[0];
        return r ? TaskId.parse(r.id) : undefined;
      };
      const appMarker = `app:${app}`;
      const appTask = (await live(appMarker)) ?? (await createTask(w, { title: `App ${app}`, body: `Everything people ask of app ${app} arrives as one thread per person under this task.`, assignee, markers: [appMarker], by: { kind: "system" }, authority: "external", quiet: true }));
      const marker = `app-ask:${app}:${viewer.email}`;
      return (await live(marker)) ?? (await createTask(w, { title: `${app}: ${viewer.name || viewer.email}`.slice(0, 200), assignee, parent: appTask, markers: [marker], by: { kind: "system" }, authority: "external", quiet: true }));
    });
  }
  // The comment is what wakes the owning agent: it is posted last, once the request is stored and names this thread.
  async function post(task: TaskId, viewer: { email: string }, id: string, body: string): Promise<void> {
    await d.gate.store.tx(async (tx) => {
      // A thread its agent closed since is not woken by a comment: refused here, so the request is taken back and a retry starts a new one.
      const open = await tx.query(`select 1 from core.tasks where workspace_id = $1 and id = $2 and ${OPEN_TASK()} for no key update`, [ws, task]);
      if (!open.rowCount) throw new Error("the viewer's thread was closed");
      await comment({ ...d.work, tx, ws }, task, { body, by: { kind: "connector", connection: "apps", externalId: viewer.email, attestedOwner: false }, effect: { key: `app-request:${id}`, item: id } });
    });
  }

  http.route("POST", "/v1/gate/app-request/new", async (req) => {
    if (!d.fromGate(req)) return hidden();
    const b = NewBody.safeParse(await req.json().catch(() => undefined));
    if (!b.success) return json(400, { error: "send {text}, {action, inputs}, {kind: \"access\", text, context?} or {kind: \"feedback\"}" });
    const kind = b.data.kind ?? (b.data.action !== undefined ? "action" : "ask");
    const text = (b.data.text ?? "").trim();
    if ((kind === "ask" || kind === "access") && !text) return json(400, { error: `${kind} needs text` });
    if (kind === "ask" && b.data.context !== undefined) return json(400, { error: "context belongs to an access request" });
    if (kind === "action" && b.data.action === undefined) return json(400, { error: "an action needs its name" });
    const v = await visitor(b.data).catch((e: unknown) => (log("error", "app request", "the visitor check failed", e), { status: 503 as const, why: "unavailable: try again" }));
    if ("status" in v) return json(v.status, { error: v.why });
    const { app, email, name, role } = v.ok;
    // The test user's page only signals feedback: its asks or actions would wake the app's agent.
    if (v.ok.test && kind !== "feedback") return json(403, { error: "the test user sends feedback only" });
    const row = (await d.gate.store.pool.query(
      `select a.owner, a.decl from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [ws, app],
    )).rows[0];
    if (!row) return json(404, { error: "no such app" });
    let action: { name: string; does: string } | undefined;
    if (kind === "action") {
      const declared = DECL.parse(row.decl).actions?.find((x) => x.name === b.data.action);
      const given = Object.keys(b.data.inputs ?? {});
      // Exactly the inputs the app declared for it: a missing one would leave the owning agent to guess the target.
      if (!declared || given.some((k) => !declared.inputs.includes(k)) || declared.inputs.some((k) => !given.includes(k))) return json(400, { error: `${app} declares no such action, or not with exactly those inputs` });
      action = declared;
    }
    // Scoped to the app and the verified viewer, so one person's key never names another's request.
    const id = `req_${b.data.key ? createHash("sha256").update(`${app}\n${email}\n${b.data.key}`).digest("hex").slice(0, 12) : randomBytes(6).toString("hex")}`;
    const viewer = { email, name };
    let task: TaskId | undefined;
    try {
      // A resent request whose comment was posted already keeps its thread: nothing is posted again.
      const delivered = (await d.gate.store.pool.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [ws, `app-request:${id}`])).rowCount !== 0;
      if ((kind === "ask" || kind === "action") && !delivered) task = await thread(app, String(row.owner), viewer);
      // The request is stored (and counted against the person's and the app's limits) before anything wakes the owning agent; a
      // request sent again under its key is the stored one, and its comment is posted at most once (its effect key).
      const made = Made.parse(
        await worker("request_new", { id, app, kind, email, name, role, ...(text ? { text } : {}), ...(b.data.context !== undefined ? { context: b.data.context } : {}), ...(b.data.action !== undefined ? { action: b.data.action, inputs: b.data.inputs ?? {} } : {}), ...(task ? { thread: task } : {}) }),
      );
      if ("limited" in made) return json(429, { error: made.limited });
      if (task) {
        const said = kind === "ask" ? text : `Action ${b.data.action ?? ""} (${action?.does ?? ""})\n${JSON.stringify(b.data.inputs ?? {})}`;
        try {
          await post(task, viewer, id, `Request ${id} (${kind}) from ${name || email}, role ${role}:\n${said}`);
        } catch (e) {
          // Nobody was told: the request goes too, so a retry does not leave a second one nobody will answer. A resend of it that
          // posted meanwhile keeps it.
          const posted = await d.gate.store.pool.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [ws, `app-request:${id}`]).then((r) => r.rowCount !== 0, (err: unknown) => (log("error", "apps", "reading whether an app request was posted failed", err), false));
          if (!posted) await worker("request_drop", { id }).catch((err: unknown) => log("error", "apps", "app request drop failed", err));
          throw e;
        }
      }
      return json(200, { id: made.id, status: made.status });
    } catch (e) {
      log("error", "apps", "app request failed", e);
      return json(503, { error: "unavailable: try again" });
    }
  });

  const read = (op: string, withId: boolean) =>
    async (req: Request): Promise<Response> => {
      if (!d.fromGate(req)) return hidden();
      const raw: unknown = await req.json().catch(() => undefined);
      const b = (withId ? OneBody : Viewer).safeParse(raw);
      if (!b.success || b.data.test !== undefined) return json(400, { error: withId ? "send host, who and a request id" : "send host and who" });
      const v = await visitor(b.data);
      if ("status" in v) return json(v.status, { error: v.why });
      try {
        // Only the visitor's own items: the app and the viewer's email come from the gate's verified identity, never the body.
        const out = await worker(op, { app: v.ok.app, email: v.ok.email, ...("id" in b.data ? { id: b.data.id } : {}) });
        return out === null ? json(404, { error: "no such request" }) : json(200, out);
      } catch (e) {
        log("error", "apps", "app request read failed", e);
        return json(503, { error: "unavailable: try again" });
      }
    };
  http.route("POST", "/v1/gate/app-request/one", read("request_one", true));
  http.route("POST", "/v1/gate/app-request/mine", read("request_mine", false));
}
