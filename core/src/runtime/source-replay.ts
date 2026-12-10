// `core.source_replay`: re-read one source scope from an earlier instant without moving its live cursor. It is the same
// destructive, AI-reviewed `core` path as `fleet_operate`, because it changes the kernel's own ingest state; the next normal
// pass does the reading, so the account's pacing applies and a replay can never read in bulk inside the tool.
import { z } from "zod";
import { AgentId, refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { loadScope, replay, type SourcesDeps } from "../sources/index.ts";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";
import { claimedWrite } from "./claimed-write.ts";

export const SOURCE_REPLAY = "source_replay";
const DAY = 86_400_000;
const TARGET = z.union([z.literal("start"), z.iso.datetime({ offset: true })]);

const Args = z.strictObject({
  source: z.string().min(1).max(100),
  account: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  from: TARGET.optional().describe("An ISO 8601 instant, or `start` for the scope's retained start (the default)."),
  reason: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
});
type Args = z.infer<typeof Args>;
const Prepared = Args.extend({
  bound: z.strictObject({ agent: AgentId, sentence: z.string(), from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }),
});

const DESCRIPTION =
  "Re-read one source scope from an earlier instant without moving its live cursor: the next normal pass walks history from `from` to now, silently and idempotently, under the account's own pacing. `from` is an ISO 8601 instant, or `start` for the scope's retained start (the default). Retention clamps it; a vendor that lists only from later moves it to its earliest. The AI reviewer reads `reason`.";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["source", "account", "scope", "reason"],
  properties: {
    source: { type: "string", minLength: 1, maxLength: 100 },
    account: { type: "string", minLength: 1, maxLength: 200 },
    scope: { type: "string", minLength: 1, maxLength: 200 },
    from: { type: "string", description: "An ISO 8601 instant, or `start` for the scope's retained start (the default)." },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};

/** Writes the tool's row for every workspace (idempotent, at each start), like the other `core` tools. */
export async function installSourceReplayTools(tx: Tx): Promise<void> {
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends)
     select w.id, 'core', $1, 'destructive', false, $2, $3, false, 'ai', $4 from core.workspaces w
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = false, description = excluded.description,
       input_schema = excluded.input_schema, fenced = false, review = 'ai', sends = excluded.sends`,
    [SOURCE_REPLAY, DESCRIPTION, JSON.stringify(SCHEMA), JSON.stringify({ none: "a source replay moves one scope's re-read cursor on this server; it sends no message" })],
  );
}

const target = (s: { liveSince: Date | null; historyDays: number }, from: Args["from"]): Date | undefined => {
  if (!s.liveSince) return undefined;
  const floor = new Date(s.liveSince.getTime() - s.historyDays * DAY);
  const asked = from === undefined || from === "start" ? floor : new Date(Date.parse(from));
  return Number.isNaN(asked.getTime()) ? undefined : asked < floor ? floor : asked;
};

export function sourceReplayOps(d: { store: Store; now: () => Date; sources: () => SourcesDeps | undefined }) {
  const ports: Pick<ToolPorts, "prepare"> = {
    // The reviewer's card from the live scope: the resolved retained start, the scope's current live position and why.
    async prepare(ref, c: ToolCall & { ws: WorkspaceId }) {
      if (!ref) return refuse("not_allowed", "a source replay is an agent's call");
      const a = Args.safeParse(c.args);
      if (!a.success) {
        const issue = a.error.issues[0];
        return refuse("bad_args", `pass { source, account, scope, from?: ISO instant | "start", reason }: ${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim());
      }
      const deps = d.sources();
      if (!deps) return refuse("not_wired", "the source runner is not up yet");
      if (!deps.source(a.data.source)) return refuse("unknown_source", `source ${a.data.source} is not loaded`);
      const s = await d.store.tx((tx) => loadScope(tx, c.ws, a.data, { lock: false }));
      if (!s) return refuse("unknown_scope", `no scope ${a.data.scope} for ${a.data.source}/${a.data.account}`);
      if (s.state === "retired") return refuse("not_replayable", "a retired scope has no live position to keep");
      if (s.state === "starting") return refuse("not_replayable", "the scope has not started yet");
      if (s.state === "needs_resync") return refuse("not_replayable", "the scope's live cursor needs the Board's resync; a replay keeps it");
      if (s.liveRun !== null) return refuse("superseded", "a pass is running on the scope: replay after it ends");
      if (s.historyDays <= 0) return refuse("not_replayable", "the scope keeps no history to replay");
      if (s.state === "history") return refuse("superseded", "a history walk is pending on the scope: replay after it finishes");
      const now = d.now();
      const at = target(s, a.data.from);
      if (!at) return refuse("not_replayable", "the scope has no start");
      if (at.getTime() >= now.getTime()) return refuse("bad_args", "`from` must be before now");
      const to = now.toISOString();
      const sentence = `Re-read source ${a.data.source}/${a.data.account}/${a.data.scope} from ${at.toISOString()} (or the vendor's earliest if later) to ${to}, keeping its live position.`;
      return { args: { ...a.data, bound: { agent: ref.agent, sentence, from: at.toISOString(), to } } };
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
        to: a.bound.to,
        claim: async (tx) => {
          const who = await claimedWrite(tx, x.writeId, SOURCE_REPLAY);
          return "failed" in who ? who : { agent: who.agent, attempt: who.attempt };
        },
      });
      if ("kind" in r) return { outcome: "failed", error: `${r.code}: ${r.why}` };
      return { outcome: "delivered", result: { text: `Replaying ${a.source}/${a.account}/${a.scope} from ${r.from} to ${r.to}; the next pass reads it under the account's pacing.` } };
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
