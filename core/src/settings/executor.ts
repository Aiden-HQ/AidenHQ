import { z } from "zod";
import { AgentId, Authority, refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { holds } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { canonicalJson } from "@aidenhq/core-sdk";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";
import { rate, validateSettings } from "./authority.ts";
import { Subject, withDecision } from "./decide.ts";
import type { SettingsPorts } from "./kinds.ts";
import { ctxOf, read, save } from "./revisions.ts";

// The `core` connection: settings changes an agent makes through the write record, so they share its review, its
// owner decisions and its effect keys with every other write.
export const CORE_CONNECTION = "core";

const ChangeIn = z.object({ subject: Subject, value: z.unknown(), base: z.number().int().min(0) });
// Stripping, not strict: anything else the agent sends (a `bound` of its own, a made-up flag) is dropped before binding.
const ChangesIn = z.object({ changes: z.array(ChangeIn).min(1).max(50) });
// One plain line each, so a decision can never add lines or headings to the profile.
const Line = z.string().trim().max(500).regex(/^[^\n\r]*$/, "one line");
const DecisionIn = z.object({ decision: Line.min(3), replaces: Line.optional() });
const Bound = z.object({ rating: z.enum(["plain", "authority", "owner_only"]), actor: AgentId, effective: z.unknown() });
const Prepared = ChangesIn.extend({ bound: Bound });

const changesSchema = {
  type: "object",
  required: ["changes"],
  properties: {
    changes: {
      type: "array",
      items: {
        type: "object",
        required: ["subject", "value", "base"],
        properties: {
          subject: { type: "object", description: "{ kind: setting, key } | { kind: agent, agent, field } | { kind: grant, agent, connection } | { kind: schedule, schedule, field } | { kind: module, module } | { kind: marketplace, name }" },
          value: { description: "the new value; null resets the subject to its default" },
          base: { type: "integer", description: "the subject's revision you read" },
        },
      },
    },
  },
};

/** The core tools' rows; the loader writes them like any connection's tools. */
const CORE_TOOLS = [
  { tool: "change_settings", access: "write", needsOwner: false, description: "Change settings, agents, grants, schedules or modules where the change widens no authority. Applies at once with Undo.", inputSchema: changesSchema },
  {
    tool: "change_authority",
    access: "destructive",
    // Any agent may ask, whoever started its task: the AI reviewer reads every change, and the owner decides what is the owner's.
    needsOwner: false,
    description: "Change settings that widen authority (turn a module on, re-enable an agent, unpause a schedule, add tools to a grant, the timezone, an owner setting). The AI reviewer reads it, and the owner decides what is the owner's.",
    inputSchema: changesSchema,
  },
  {
    tool: "record_decision",
    access: "write",
    // A standing owner decision comes from the owner's own request, never from outside input.
    needsOwner: true,
    description: "Record one standing owner decision in the owner profile (optionally replacing an earlier line).",
    inputSchema: { type: "object", required: ["decision"], properties: { decision: { type: "string" }, replaces: { type: "string" } } },
  },
] as const;

/** Writes the core tools' rows for every workspace (idempotent): the runtime runs it at each start, so a changed row is current. */
export async function installCoreTools(tx: Tx): Promise<void> {
  for (const t of CORE_TOOLS) {
    await tx.query(
      `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends)
       select w.id, $1, $2, $3, $4, $5, $6, false, 'ai', $7 from core.workspaces w
       on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = excluded.needs_owner, description = excluded.description,
         input_schema = excluded.input_schema, fenced = false, review = 'ai', sends = excluded.sends`,
      [CORE_CONNECTION, t.tool, t.access, t.needsOwner, t.description, JSON.stringify(t.inputSchema), JSON.stringify({ none: "settings revision; recorded with Undo" })],
    );
  }
}

export function coreTools(store: Store, ports: SettingsPorts, now: () => Date) {
  // record_decision: the profile with the one line merged, as a save of owner_profile at the revision read now.
  async function decision(tx: Tx, ws: WorkspaceId, args: unknown): Promise<z.infer<typeof ChangesIn> | Refusal> {
    const d = DecisionIn.safeParse(args);
    if (!d.success) return refuse("bad_args", "pass { decision, replaces? }");
    const ctx = ctxOf(ws, ports, now());
    const [row] = await read(tx, ws, [{ kind: "setting", key: "owner_profile" }], ctx);
    const next = withDecision(z.string().catch("").parse(row?.value), d.data.decision, d.data.replaces);
    if (typeof next !== "string") return next;
    return { changes: [{ subject: { kind: "setting", key: "owner_profile" }, value: next, base: row?.rev ?? 0 }] };
  }

  // Binds `{ rating, actor, effective }` into the args before the digest, so the reviewer and the owner decide this exact
  // change by this exact agent.
  async function prepare(ref: AttemptRef | undefined, c: ToolCall): Promise<{ args: unknown } | Refusal> {
    if (!ref) return refuse("not_allowed", "a settings change is an agent's call");
    const ctx = ctxOf(ref.ws, ports, now());
    const out = await store.tx(async (tx): Promise<{ args: unknown } | Refusal> => {
      const parsed = c.tool === "record_decision" ? await decision(tx, ref.ws, c.args) : ChangesIn.safeParse(c.args).data ?? refuse("bad_args", "pass { changes: [{ subject, value, base }] }");
      if ("kind" in parsed) return parsed;
      const r = await rateFor(tx, ref.ws, c.tool, parsed.changes, ref.agent);
      if ("kind" in r) return r;
      return { args: { changes: parsed.changes, bound: { rating: r.rating, actor: ref.agent, effective: r.effective } } };
    });
    if ("kind" in out) return out;
    const changes = Prepared.parse(out.args).changes;
    const bad = await validateSettings(ref.ws, changes, ctx);
    return bad ?? out;
  }

  // The rating rules per tool: change_settings only for plain changes; record_decision only for the owner profile.
  async function rateFor(tx: Tx, ws: WorkspaceId, tool: string, changes: z.infer<typeof ChangesIn>["changes"], agent: AgentId) {
    const ctx = ctxOf(ws, ports, now());
    // The profile's writer tool: plain, bound to the exact text and revision it merged into.
    if (tool === "record_decision") return { rating: "plain" as const, effective: changes };
    const r = await rate(tx, ws, changes, ctx, agent);
    if ("kind" in r) return r;
    if (tool === "change_settings" && r.rating !== "plain") return refuse("needs_change_authority", `this change rates ${r.rating}: use core.change_authority, which the AI reviewer reads${r.rating === "owner_only" ? " and the owner decides" : ""}`);
    return r;
  }

  async function claimantRefusal(tx: Tx, ws: WorkspaceId, attempt: string, tool: string): Promise<string | undefined> {
    const a = Claimant.safeParse((await tx.query("select agent_id, task_id, fence, authority from core.attempts where workspace_id = $1 and id = $2", [ws, attempt])).rows[0]);
    if (!a.success) return "stale_authority: no attempt claims this write";
    const ref: AttemptRef = { ws, agent: a.data.agent_id, task: a.data.task_id, attempt: z.string().min(1).brand<"AttemptId">().parse(attempt), fence: a.data.fence, authority: a.data.authority };
    if (!(await holds(tx, ref))) return "stale_authority: the attempt no longer holds its task";
    const g = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ws, ref.agent, CORE_CONNECTION, tool]);
    return g.rowCount ? undefined : `not_granted: the agent no longer holds core.${tool}`;
  }

  const ports$: ToolPorts = {
    prepare,
    read: async () => ({ kind: "refused", code: "not_a_read", why: "the core connection has no read tools" }),
  };

  const WriteRow = z.object({ workspace_id: z.string(), agent_id: AgentId.nullable(), attempt_id: z.string().nullable(), claimed_by: z.string().nullable(), authority: Authority });
const Claimant = z.object({ agent_id: AgentId, task_id: z.uuid().brand<"TaskId">(), fence: z.number(), authority: Authority });

  // Execute: the stored result for a repeated effect key, else the same rating recomputed under the locks; any difference
  // from what was bound (rating, effective change or agent) refuses, and nothing is saved.
  const executor: Executor = {
    async execute(w) {
      try {
        return await store.tx(async (tx) => {
          const row = WriteRow.parse((await tx.query("select workspace_id, agent_id, attempt_id, claimed_by, authority from core.writes where id = $1", [w.writeId])).rows[0]);
          const ws = z.uuid().brand<"WorkspaceId">().parse(row.workspace_id);
          const had = await tx.query("select id from core.revisions where workspace_id = $1 and effect_key = $2", [ws, w.effectKey]);
          if (had.rows[0]) return { outcome: "delivered" as const, result: { revision: z.string().parse(had.rows[0].id) } };
          const args = Prepared.parse(w.args);
          if (!row.agent_id || !row.attempt_id || row.agent_id !== args.bound.actor) return { outcome: "failed" as const, error: "rating_changed: this change was bound to another agent" };
          // The subject counters first (rateFor locks them), then the claimant's task and grant: the order a save takes.
          const now$ = await rateFor(tx, ws, w.tool, args.changes, row.agent_id);
          // The claimant still holds its task and the tool's grant, checked in the transaction that saves.
          const bad = await claimantRefusal(tx, ws, row.claimed_by ?? row.attempt_id, w.tool);
          if (bad) return { outcome: "failed" as const, error: bad };
          if ("kind" in now$) return { outcome: "failed" as const, error: `${now$.code}: ${now$.why}` };
          if (now$.rating !== args.bound.rating || canonicalJson(now$.effective) !== canonicalJson(args.bound.effective)) {
            return { outcome: "failed" as const, error: `rating_changed: ${args.changes.map((ch) => JSON.stringify(ch.subject)).join(", ")} changed since it was reviewed (now ${now$.rating}): file the change again` };
          }
          const saved = await save(
            tx,
            ws,
            { changes: args.changes, by: { kind: "agent", agent: row.agent_id, attempt: z.string().min(1).brand<"AttemptId">().parse(row.attempt_id) }, authority: row.authority, via: "agent", effectKey: w.effectKey },
            ctxOf(ws, ports, now()),
          );
          if ("kind" in saved) throw new SaveFailed(`${saved.code}: ${saved.why}`);
          return { outcome: "delivered" as const, result: saved };
        });
      } catch (err) {
        if (err instanceof SaveFailed) return { outcome: "failed", error: err.message };
        throw err;
      }
    },
    // A revision under the effect key is the proof: delivery is never unknown.
    async status(w) {
      const { rowCount } = await store.pool.query("select 1 from core.revisions where effect_key = $1", [w.effectKey]);
      return rowCount ? "delivered" : "failed";
    },
  };
  return { ports: ports$, executor };
}

// A refused save after the locks rolls its transaction back (the placeholder counters included) and fails the write.
class SaveFailed extends Error {}
