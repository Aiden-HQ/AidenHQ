import { z } from "zod";
import type { Http } from "../http/index.ts";
import type { Session } from "../identity/index.ts";
import { refuse, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { ToolCall, ToolResult } from "../writes/index.ts";
import type { Registry } from "./registry.ts";

// A setup flow's `action` step ([R:core.writes-through-executor]): the owner presses it in their own session, and the
// step's `op: setup:<connection>.<tool>` names one of that module's declared write tools. The kernel files it as an owner
// write, so it goes through the same record, render check and executor as every vendor write, and only an owner session
// reaches it. An agent's call is refused before anything is recorded, and the executor refuses to run the tool for any
// write that is not the owner's.

type OwnerWrite = (ws: WorkspaceId, w: ToolCall & { user: UserId; key: string }) => Promise<ToolResult>;
const Body = z.strictObject({ request: z.string().min(8).max(100), args: z.record(z.string(), z.unknown()).default({}) });
const OP = /^setup:([a-z][a-z0-9_-]*)\.([a-z][a-z0-9_]*)$/;

/** Whether a tool is a setup action's: only an owner write ever runs it. */
export function ownerOnly(m: { manifest: { setup_flows?: { steps: { kind: string; op?: string | undefined }[] }[] | undefined } }, connection: string, tool: string): boolean {
  return (m.manifest.setup_flows ?? []).some((f) => f.steps.some((s) => s.kind === "action" && s.op === `setup:${connection}.${tool}`));
}

/** The action step's write tool, when `connection` is its module's and the step is an action of a flow there. */
export function setupAction(registry: Registry, connection: string, flow: string, step: string): { connection: string; tool: string } | undefined {
  for (const m of registry.modules.values()) {
    const c = m.manifest.connections?.[connection];
    if (!c) continue;
    const s = m.manifest.setup_flows?.find((f) => f.id === flow)?.steps.find((x) => x.id === step);
    const op = s?.kind === "action" && s.op ? OP.exec(s.op) : null;
    if (!op || op[1] !== connection) return undefined;
    return c.tools.write.includes(op[2] ?? "") ? { connection, tool: op[2] ?? "" } : undefined;
  }
  return undefined;
}

export function mountSetup(http: Http, o: { ws: WorkspaceId; registry: Registry; session(cookie: string): Promise<Session | undefined>; ownerWrite: OwnerWrite }): void {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  http.route("POST", "/c/:connection/setup/:flow/:step", async (req, params) => {
    const sess = await o.session(req.headers.get("cookie") ?? "");
    if (!sess || sess.role !== "owner" || sess.workspace !== o.ws) return json(refuse("not_owner", "sign in to the board as its owner"), 401);
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return json(refuse("bad_request", "send JSON"), 415);
    const action = setupAction(o.registry, params.connection ?? "", params.flow ?? "", params.step ?? "");
    if (!action) return json(refuse("unknown_step", "no such setup action on this connection"), 404);
    const b = Body.safeParse(await req.json().catch(() => undefined));
    if (!b.success) return json(refuse("bad_request", "an action takes { request, args? }: request is the press's own id, so a retried press runs once"), 400);
    // The press's id keys the write: a retry of one press answers with its first outcome, a new press is a new write.
    const r = await o.ownerWrite(o.ws, { ...action, args: b.data.args, user: sess.user, key: `setup:${params.flow}:${params.step}:${b.data.request}` });
    return r.kind === "refused" ? json(r, 409) : json(r);
  });
}
