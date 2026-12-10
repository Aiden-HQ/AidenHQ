// `core.source_replay`: re-read one source scope from an earlier instant without moving its live cursor (#3687). The range
// becomes owed and the scope's recovery walk reads it back under the account's pacing, announcing what was never announced. A
// re-read changes nothing it cannot read again, so it is an unreviewed write (ruling 12-10, A-4).
import { z } from "zod";
import { AgentId, refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { loadScope, replay, type SourcesDeps } from "../sources/index.ts";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";
import { claimedWrite } from "./claimed-write.ts";

export const SOURCE_REPLAY = "source_replay";
const TARGET = z.iso.datetime({ offset: true });

const Args = z.strictObject({
  source: z.string().min(1).max(100),
  account: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  from: TARGET.describe("An ISO 8601 instant before now."),
  reason: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
});
type Args = z.infer<typeof Args>;
const Prepared = Args.extend({
  bound: z.strictObject({ agent: AgentId, sentence: z.string(), from: z.iso.datetime({ offset: true }) }),
});

const DESCRIPTION =
  "Re-read one source scope from an earlier instant without moving its live cursor: the range from `from` to now is owed, and the scope's next passes read it back under the account's own pacing, announcing whatever in it was never announced (what was is never announced twice). `from` is an ISO 8601 instant before now; it may reach before the scope's first sync. What the vendor no longer serves is recorded with its bounds. `reason`: one line, why.";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["source", "account", "scope", "reason"],
  properties: {
    source: { type: "string", minLength: 1, maxLength: 100 },
    account: { type: "string", minLength: 1, maxLength: 200 },
    scope: { type: "string", minLength: 1, maxLength: 200 },
    from: { type: "string", description: "An ISO 8601 instant before now." },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};

/** Writes the tool's row for every workspace (idempotent, at each start), like the other `core` tools. */
export async function installSourceReplayTools(tx: Tx): Promise<void> {
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends)
     select w.id, 'core', $1, 'write', false, $2, $3, false, 'none', $4 from core.workspaces w
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = false, description = excluded.description,
       input_schema = excluded.input_schema, fenced = false, review = 'none', sends = excluded.sends`,
    [SOURCE_REPLAY, DESCRIPTION, JSON.stringify(SCHEMA), JSON.stringify({ none: "a source replay owes one scope's range on this server; it sends no message" })],
  );
}

export function sourceReplayOps(d: { store: Store; now: () => Date; sources: () => SourcesDeps | undefined }) {
  const ports: Pick<ToolPorts, "prepare"> = {
    // The write's record: the scope and where its owed range starts.
    async prepare(ref, c: ToolCall & { ws: WorkspaceId }) {
      if (!ref) return refuse("not_allowed", "a source replay is an agent's call");
      const a = Args.safeParse(c.args);
      if (!a.success) {
        const issue = a.error.issues[0];
        return refuse("bad_args", `pass { source, account, scope, from: ISO instant, reason }: ${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim());
      }
      const deps = d.sources();
      if (!deps) return refuse("not_wired", "the source runner is not up yet");
      if (!deps.source(a.data.source)) return refuse("unknown_source", `source ${a.data.source} is not loaded`);
      const s = await d.store.tx((tx) => loadScope(tx, c.ws, a.data, { lock: false }));
      if (!s) return refuse("unknown_scope", `no scope ${a.data.scope} for ${a.data.source}/${a.data.account}`);
      if (s.state === "retired") return refuse("not_replayable", "a retired scope reads nothing: resync it to read it again");
      const at = new Date(Date.parse(a.data.from));
      if (at.getTime() >= d.now().getTime()) return refuse("bad_args", "`from` must be before now");
      const sentence = `Re-read source ${a.data.source}/${a.data.account}/${a.data.scope} from ${at.toISOString()} to now, announcing what was never announced.`;
      return { args: { ...a.data, bound: { agent: ref.agent, sentence, from: at.toISOString() } } };
    },
  };

  const executor: Pick<Executor, "execute"> & { status(x: { ws: WorkspaceId; connection: string; effectKey: string }): Promise<"delivered" | "failed" | undefined> } = {
    async execute(x) {
      const p = Prepared.safeParse(x.args);
      if (!p.success) return { outcome: "failed", error: "bad_args: the write's arguments are not a prepared source replay" };
      const a = p.data;
      const deps = d.sources();
      if (!deps) return { outcome: "failed", error: "not_wired: the source runner is not up yet: file it again" };
      const r = await replay(deps, x.ws, a.source, a.account, a.scope, a.bound.from, {
        reason: a.reason,
        effectKey: x.effectKey,
        claim: async (tx) => {
          const who = await claimedWrite(tx, x.writeId, SOURCE_REPLAY);
          return "failed" in who ? who : { agent: who.agent, attempt: who.attempt };
        },
      });
      if ("kind" in r) return { outcome: "failed", error: `${r.code}: ${r.why}` };
      return { outcome: "delivered", result: { text: `Replaying ${a.source}/${a.account}/${a.scope} from ${r.from}; its next passes read it back under the account's pacing.` } };
    },
    // The transition and this event commit together: an event under the effect key is the proof the replay landed.
    async status(x) {
      const wrote = await d.store.pool.query("select tool from core.writes where workspace_id = $1 and effect_key = $2", [x.ws, x.effectKey]);
      if (!wrote.rowCount || wrote.rows[0]?.tool !== SOURCE_REPLAY) return undefined;
      const proof = await d.store.pool.query("select 1 from events.log where workspace_id = $1 and source = 'core' and source_id = $2", [x.ws, `source_replay:${x.effectKey}`]);
      return proof.rowCount ? "delivered" : "failed";
    },
  };
  return { ports, executor };
}
