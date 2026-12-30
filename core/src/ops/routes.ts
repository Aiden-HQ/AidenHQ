import { z } from "zod";
import { append } from "../events/index.ts";
import type { Http } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import { AgentId, TaskId, UserId, type Refusal, type WorkspaceId, log } from "../kinds/index.ts";
import type { Settings } from "../settings/index.ts";
import { within } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { stop, type WorkDeps } from "../work/index.ts";
import { readAgents } from "./agents.ts";
import { bearerIs } from "./metrics.ts";

// The platform operator's kill switch, for any operator (a hosted platform's provisioner, a self-hosted script): four routes behind the
// vault's `ops_key`, each audited in the event log. An install with no `ops_key` refuses every call. The instance pause is the host's
// (pausing stops the kernel), so it is forwarded; one agent's pause and the offboarding's revocations are the kernel's own.
export type OpsDeps = {
  store: Store;
  ws: WorkspaceId;
  key: () => string | undefined;
  settings: Pick<Settings, "read" | "save">;
  work: () => WorkDeps | undefined;
  identity: Pick<Identity, "revokeAll">;
  /** The module host's sign-ins; absent while no module host runs. */
  signin?: { disconnect(connection: string, account?: string): Promise<{ ok: true; revoked?: boolean } | Refusal> };
  /** A connection's transport kind (`adapter` signs out at its vendor by itself). */
  transport: (connection: string) => string | undefined;
  /** The host's private API, where the instance pause and the offboarding mark live; absent where no host manages this install. */
  updater?: {
    hold(reason: string): Promise<{ revision: number } | { refused: string }>;
    resume(): Promise<{ resumed: true } | { refused: string }>;
    offboard(): Promise<{ ok: true } | { refused: string }>;
  };
  /** The longest one vendor's revocation may take (default 20 s). */
  disconnectMs?: number;
};

class Fail extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const Body = z.strictObject({ agent: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/).optional() });
const HOLD_REASON = "paused by the platform operator";
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function mountOps(http: Http, d: OpsDeps): void {
  let seq = 0;
  const audit = async (route: string, agent: string | undefined, result: string) => {
    try {
      await d.store.tx((tx) => append(tx, d.ws, { source: "ops", sourceId: `${route}:${Date.now()}:${++seq}`, kind: "ops.audit", actor: { kind: "system" }, body: { route, ...(agent ? { agent } : {}), result } }));
    } catch (err) {
      log("error", "ops", "recording the audit failed", [{ route, result }, err]);
    }
  };

  async function agentIdOf(key: string): Promise<string> {
    const { rows } = await d.store.pool.query("select id::text as id from core.agents where workspace_id = $1 and (key = $2 or id::text = $2)", [d.ws, key]);
    const id = z.string().optional().parse(rows[0]?.id);
    if (!id) throw new Fail(404, `no agent ${key}`);
    return id;
  }
  const enabledOf = (id: string) => ({ kind: "agent" as const, agent: AgentId.parse(id), field: "enabled" as const });

  async function pauseAgent(key: string) {
    const id = await agentIdOf(key);
    const subject = enabledOf(id);
    const cur = (await d.settings.read(d.ws, [subject]))[0];
    if (cur?.value === true) {
      const saved = await d.settings.save(d.ws, { changes: [{ subject, value: false, base: cur.rev }], by: { kind: "system" }, authority: "owner", via: "operator" });
      if ("kind" in saved) throw new Fail(409, saved.why);
    }
    const work = d.work();
    if (!work) throw new Fail(503, "the engine is not up yet: try again");
    const { rows } = await d.store.pool.query("select task_id from core.pending where workspace_id = $1 and agent_id = $2 and live_run is not null", [d.ws, id]);
    const running: string[] = [];
    for (const r of rows) {
      const task = TaskId.parse(r.task_id);
      const out = await d.store.tx((tx) => stop({ ...work, tx, ws: d.ws }, task, { kind: "system" }, HOLD_REASON));
      if (typeof out === "object") running.push(`task ${task}: ${out.why}`);
    }
    // The pause is saved either way: no new run starts, but these still run.
    if (running.length) throw new Fail(409, `${key} is paused, but ${running.length === 1 ? "a run" : `${running.length} runs`} did not stop: ${running.join("; ")}`);
    return { ok: true };
  }

  // Restores only what the operator's own pause changed: an agent the owner had turned off has an older revision by someone else, and stays off.
  async function resumeAgent(key: string) {
    const id = await agentIdOf(key);
    const { rows } = await d.store.pool.query(
      "select r.via, c.after, c.rev from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 order by c.rev desc limit 1",
      [d.ws, `agent:${id.toLowerCase()}:enabled`],
    );
    const last = z.object({ via: z.string(), after: z.unknown(), rev: z.number() }).safeParse(rows[0]);
    if (!last.success || last.data.via !== "operator" || last.data.after !== false) return { ok: true };
    const saved = await d.settings.save(d.ws, { changes: [{ subject: enabledOf(id), value: true, base: last.data.rev }], by: { kind: "system" }, authority: "owner", via: "operator" });
    if ("kind" in saved) throw new Fail(409, saved.why);
    return { ok: true };
  }

  async function pauseInstance() {
    if (!d.updater) throw new Fail(409, "this install has no host updater to pause it with");
    const r = await d.updater.hold(HOLD_REASON);
    if ("refused" in r) throw new Fail(409, r.refused);
    return { ok: true };
  }

  async function resumeInstance() {
    if (!d.updater) throw new Fail(409, "this install has no host updater to resume it with");
    const r = await d.updater.resume();
    if ("refused" in r) throw new Fail(409, r.refused);
    return { ok: true };
  }

  // One account's vendor revocation, bounded: `pending` when the vendor failed, refused or did not answer in time, `operator` when
  // the connection has no revocation the kernel can call.
  async function revokeOne(connection: string, account: string): Promise<"ok" | "pending" | "operator"> {
    if (!d.signin) return "pending";
    try {
      const r = await within(d.signin.disconnect(connection, account), d.disconnectMs ?? 20_000, () => "late" as const);
      if (r === "late") return "pending";
      if ("kind" in r) return r.code === "no_signin" ? "operator" : "pending";
      if (r.revoked === true) return "ok";
      if (r.revoked === false) return "pending";
      return d.transport(connection) === "adapter" ? "ok" : "operator";
    } catch (err) {
      log("error", "ops", "a connection's disconnect failed", [{ connection, account }, err]);
      return "pending";
    }
  }

  async function revokeAll() {
    // The fence first: a disabled account signs in nowhere (OIDC, password, bearer, device, an app's sign-in) and its sessions and grants end in the same transaction.
    await d.store.tx(async (tx) => {
      const { rows } = await tx.query("update core.users set disabled_at = coalesce(disabled_at, now()), updated_at = now() where workspace_id = $1 returning id", [d.ws]);
      for (const r of rows) await d.identity.revokeAll(tx, d.ws, UserId.parse(r.id));
    });
    const { rows } = await d.store.pool.query("select connection, account from core.connection_accounts where workspace_id = $1 order by connection, account", [d.ws]);
    const accounts = rows.map((r) => z.object({ connection: z.string(), account: z.string() }).parse(r));
    const steps: Record<string, "ok" | "pending" | "operator"> = {};
    await Promise.all(accounts.map(async (a) => void (steps[`${a.connection}/${a.account}`] = await revokeOne(a.connection, a.account))));
    // Last: the mark stops every workload, the connections' services and this kernel with them.
    if (d.updater) steps.host = await d.updater.offboard().then((r) => ("ok" in r ? "ok" : "operator"), () => "pending");
    return { steps };
  }

  const route = (method: "GET" | "POST", name: "pause" | "resume" | "revoke-all" | "agents", run: (agent: string | undefined) => Promise<unknown>) =>
    http.route(method, `/v1/ops/${name}`, async (req) => {
      if (!bearerIs(req, d.key())) return json(401, { error: "the ops key is required" });
      let agent: string | undefined;
      try {
        if (method === "POST") {
          const raw = await req.text();
          const body = Body.safeParse(raw.trim() ? JSON.parse(raw) : {});
          if (!body.success) throw new Fail(400, "the body is JSON with an optional agent");
          agent = body.data.agent;
        }
        const out = await run(agent);
        await audit(name, agent, "ok");
        return json(200, out);
      } catch (err) {
        const status = err instanceof Fail ? err.status : err instanceof SyntaxError ? 400 : 500;
        if (status === 500) log("error", "ops", "a route failed", [name, err]);
        await audit(name, agent, `error ${status}`);
        return json(status, { error: status === 500 ? "the operation failed" : err instanceof SyntaxError ? "the body is JSON" : (err instanceof Error ? err.message : "the operation failed").slice(0, 300) });
      }
      // A pause, resume or revoke-all waits on a vendor revoke (20 s each, in parallel) or a host call (60 s).
    }, { seconds: 90 });

  route("POST", "pause", (agent) => (agent ? pauseAgent(agent) : pauseInstance()));
  route("POST", "resume", (agent) => (agent ? resumeAgent(agent) : resumeInstance()));
  route("POST", "revoke-all", () => revokeAll());
  route("GET", "agents", async () => (await readAgents(d.store, d.ws)).map((a) => ({ key: a.key, owner: a.owner, state: a.state, spend: a.spend_usd, error: { code: a.error_code, count: a.error_count } })));
}
