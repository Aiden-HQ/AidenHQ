import { z } from "zod";
import { TaskId, type ConnectSignins } from "../kinds/index.ts";
import { lockHead } from "../events/index.ts";
import type { Tx } from "../store/index.ts";
import { armFactWait, endFactWaits } from "./fact-waits.ts";
import type { W } from "./tasks.ts";

// A chat that asked for a connection waits on it as a fact (`fact-waits.ts`, source `connections`): one row per connection the
// owner may pick, keyed by what was asked of it. Whichever holds the sign-in first ends it, which wakes the chat once and drops
// the others. A new request replaces the chat's last one, so a chat has at most one.

const SOURCE = "connections";

type ConnectAsk = { connection: string; label: string; access?: string; account?: string; scopes?: readonly string[] };
type ConnectRow = { connection: string; access?: string; account?: string; label: string; since: Date; endedAt?: Date; failed?: string };

const keyOf = (o: Pick<ConnectAsk, "connection" | "access" | "account">): string => [o.connection, o.access ?? "", o.account ?? ""].join("|");
const parts = (key: string): { connection: string; access?: string; account?: string } => {
  const [connection = "", access = "", ...rest] = key.split("|");
  const account = rest.join("|");
  return { connection, ...(access ? { access } : {}), ...(account ? { account } : {}) };
};
const scopesOf = (signins: ConnectSignins, o: { connection: string; access?: string }) => (o.access ? signins.offers().find((x) => x.connection === o.connection)?.access?.[o.access]?.scopes : undefined);

/** Arms the chat's wait on any of `asks`. One already held is recorded as connected and returned: nothing is waited for. */
export async function askConnect(w: W, signins: ConnectSignins, task: TaskId, asks: readonly ConnectAsk[], o: { item?: string } = {}): Promise<ConnectAsk | undefined> {
  // Asking and the sign-in's own news take turns: a sign-in is saved with an event, so holding the event head until this
  // commits, either the read below sees it or the router sees these rows. Task then head, the order a filing takes them.
  await lockHead(w.tx, w.ws);
  await w.tx.query("delete from core.fact_waits where workspace_id = $1 and task_id = $2 and source = $3", [w.ws, task, SOURCE]);
  let held: ConnectAsk | undefined;
  for (const a of asks) {
    const scopes = scopesOf(signins, a);
    if ((await signins.holds(a.connection, { ...(a.account ? { account: a.account } : {}), ...(scopes ? { scopes } : {}) })) === "held") {
      held = a;
      break;
    }
  }
  for (const a of held ? [held] : asks) await armFactWait(w, task, { source: SOURCE, key: keyOf(a), label: a.label, ...(o.item ? { item: o.item } : {}) });
  if (held) await w.tx.query("update core.fact_waits set ended_at = now(), outcome = 'already connected' where workspace_id = $1 and task_id = $2 and source = $3", [w.ws, task, SOURCE]);
  return held;
}

/** A sign-in or a status changed on `connection`: ends each open wait it now satisfies, waking that chat once. */
export async function connectionChanged(w: W, signins: ConnectSignins, connection: string): Promise<void> {
  const open = await w.tx.query("select distinct key, label from core.fact_waits where workspace_id = $1 and source = $2 and ended_at is null and split_part(key, '|', 1) = $3", [w.ws, SOURCE, connection]);
  for (const r of open.rows) {
    const row = z.object({ key: z.string(), label: z.string() }).parse(r);
    const a = parts(row.key);
    const scopes = scopesOf(signins, a);
    if ((await signins.holds(connection, { ...(a.account ? { account: a.account } : {}), ...(scopes ? { scopes } : {}) })) !== "held") continue;
    const ended = await endFactWaits(w, { source: SOURCE, key: row.key, outcome: `${row.label} is connected. Carry on with the request that asked for it.` });
    // The connections not picked are no longer asked for.
    if (ended) await w.tx.query("delete from core.fact_waits f where f.workspace_id = $1 and f.source = $2 and f.ended_at is null and exists (select 1 from core.fact_waits g where g.workspace_id = f.workspace_id and g.task_id = f.task_id and g.source = f.source and g.ended_at is not null)", [w.ws, SOURCE]);
  }
}

/** A sign-in a person came back from failed: each open wait it could have ended keeps why, for its chat to show. */
export async function signinFailed(tx: Tx, ws: W["ws"], o: { connection: string; account?: string | undefined; why: string }): Promise<void> {
  await tx.query("update core.fact_waits set outcome = $5 where workspace_id = $1 and source = $2 and ended_at is null and split_part(key, '|', 1) = $3 and split_part(key, '|', 3) in ('', $4)", [ws, SOURCE, o.connection, o.account ?? "", o.why]);
}

/** The chat's connect request as it stands, or nothing when it never made one. */
export async function connectRows(tx: Tx, ws: W["ws"], task: TaskId): Promise<ConnectRow[]> {
  const { rows } = await tx.query("select key, label, armed_at, ended_at, outcome from core.fact_waits where workspace_id = $1 and task_id = $2 and source = $3 order by label", [ws, task, SOURCE]);
  return rows.map((r) => {
    const x = z.object({ key: z.string(), label: z.string(), armed_at: z.date(), ended_at: z.date().nullable(), outcome: z.string().nullable() }).parse(r);
    return { ...parts(x.key), label: x.label, since: x.armed_at, ...(x.ended_at ? { endedAt: x.ended_at } : x.outcome ? { failed: x.outcome } : {}) };
  });
}
