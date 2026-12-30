import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { Decider } from "../writes/index.ts";
import { decisionText } from "./text.ts";

// One approval-tap path for every channel ([R:design.one-way]): a phone's Approve or Reject (a paired device) and an
// owner channel's inline button (Telegram) both come here. The tap is held to the owner's Phone approvals setting, and
// where it was made on a notification it must name that notification's text, which has to be the kernel's own for this
// decision, so a look-alike notice another writer drew never carries a decision. The decision itself binds the digest.

const Shown = z.object({ connection: z.string(), args: z.unknown(), rendered: z.unknown(), account: z.string().nullable(), reason: z.string().nullable(), text: z.string() });
const Known = z.object({ connection: z.string(), tool: z.string(), pending: z.boolean(), digest: z.string() });

export type TapDeps = {
  decide(tx: Tx, ws: WorkspaceId, id: string, b: { digest: string; decision: "approve" | "reject"; by: Decider; via: "device" | "channel"; reason?: string; stale?: boolean }): Promise<{ id: string; state: "approved" | "rejected" } | Refusal>;
  /** May a phone or channel tap decide a write on this connection (the setting `push_decide`)? */
  covers(tx: Tx, call: { connection: string; tool: string }): Promise<boolean>;
};
type Tap = {
  id: string;
  /** The decision's digest, whole, or its first 16 or more characters (a channel button's data is short). */
  digest: string;
  decision: "approve" | "reject";
  by: Decider;
  via: "device" | "channel";
  /** Whether a notification text must be named (always for a channel's button). */
  needShown: boolean;
  shown?: string | undefined;
  reason?: string | undefined;
  stale?: boolean | undefined;
};

// The text each of a decision's notifications shows now: the kernel's summary and the request, whole or a pointer to the Board.
export async function shownTexts(tx: Tx, ws: WorkspaceId, id: string): Promise<{ text: string; whole: boolean }[]> {
  const { rows } = await tx.query(
    `select w.connection, w.args, w.rendered, w.account, n.text,
     (select e.body->>'reason' from events.log e where e.workspace_id = x.workspace_id and e.source = 'core' and e.source_id = 'decision.opened:' || x.id::text) as reason from core.decisions x join core.writes w on w.workspace_id = x.workspace_id and w.id = x.write_id
     join core.notices n on n.workspace_id = x.workspace_id and n.decision_id = x.id where x.workspace_id = $1 and x.id = $2`,
    [ws, id],
  );
  return rows.map((r) => Shown.parse(r)).map((r) => decisionText(r.text, r));
}

export async function tapDecision(tx: Tx, ws: WorkspaceId, d: TapDeps, t: Tap): Promise<{ id: string; state: "approved" | "rejected" } | Refusal> {
  const known = await tx.query("select w.connection, w.tool, x.state = 'pending' as pending, x.digest from core.decisions x join core.writes w on w.workspace_id = x.workspace_id and w.id = x.write_id where x.workspace_id = $1 and x.id = $2", [ws, t.id]);
  const call = Known.safeParse(known.rows[0]);
  if (!call.success) return refuse("not_found", "no such decision");
  if (t.digest.length < 16 || !call.data.digest.startsWith(t.digest)) return refuse("digest_mismatch", "the request changed since it was shown: decide on the current one");
  if (t.needShown && call.data.pending && !(await shownTexts(tx, ws, t.id)).some((v) => v.whole && v.text === t.shown)) return refuse("not_shown", "this tap wasn't made on the decision's own notification: decide it on the Board");
  if (!(await d.covers(tx, call.data))) return refuse("forbidden", "Phone approvals don't cover this decision: decide it on the Board");
  return d.decide(tx, ws, t.id, { digest: call.data.digest, decision: t.decision, by: t.by, via: t.via, ...(t.reason ? { reason: t.reason } : {}), ...(t.stale ? { stale: true } : {}) });
}

/** `all`: every decision whose notification this channel delivered, and that showed its whole request, delivered no later than `before` (epoch milliseconds: when the button's notification was composed), and the decision (`decision`) that notification is about. */
type ChannelTap = { answer: "approve" | "reject"; decision?: string | undefined; digest?: string | undefined; shown?: string | undefined; all?: boolean | undefined; before?: number | undefined; quoted?: { at: string; id: string } | undefined };

const sentence = (text: unknown) => String(text ?? "").split("\n")[0]?.replace(/\s+/g, " ").trim().slice(0, 200) || "the request";

/**
 * An owner channel's button press, as the words the owner reads back where they tapped. One decision is decided on its own
 * digest and the notification text the button sat under; `all` decides every decision still waiting whose notification
 * this channel delivered (each on its own current digest: one that changed, expired or is not covered is skipped and named).
 */
export async function tapFromChannel(tx: Tx, ws: WorkspaceId, d: TapDeps, connection: string, t: ChannelTap): Promise<string> {
  const verb = t.answer === "approve" ? "Approved" : "Rejected";
  const by = { channel: connection };
  if (!t.all) {
    if (!t.decision || !t.digest) return "That button is not a decision I can act on: open it on the Board.";
    // Quoting the notification stands for the text a button names, so long as that notification showed the request whole.
    if (t.quoted) {
      // The quoted message is a notification this channel delivered for this very decision, and it showed the request whole.
      const sent = await tx.query(
        `select 1 from core.notices n join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id
         where n.workspace_id = $1 and n.decision_id = $2 and w.connection = $3 and w.state = 'delivered' and w.outcome #>> $4::text[] = $5 limit 1`,
        [ws, t.decision, connection, t.quoted.at.split("/").slice(1), t.quoted.id],
      );
      if (!sent.rowCount) return "That is not the notification of this request: quote the request's own message, or decide it on the Board.";
      if (!(await shownTexts(tx, ws, t.decision)).some((v) => v.whole)) return "That request was too long to show here: decide it on the Board.";
    }
    const r = await tapDecision(tx, ws, d, { id: t.decision, digest: t.digest, decision: t.answer, by, via: "channel", needShown: t.quoted === undefined, shown: t.shown });
    const n = await tx.query("select text from core.notices where workspace_id = $1 and decision_id = $2 limit 1", [ws, t.decision]);
    const what = sentence(n.rows[0]?.text);
    if ("state" in r) return r.state === "rejected" ? `Rejected: ${what} Nothing will run.` : `Approved: ${what} It runs now; the result shows on the Board's card and the task.`;
    return `Not ${t.answer === "approve" ? "approved" : "rejected"}: ${r.why}.`;
  }
  const { rows } = await tx.query(
    `select distinct x.id, x.digest, n.text from core.decisions x join core.notices n on n.workspace_id = x.workspace_id and n.decision_id = x.id
     join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id and w.connection = $2 and w.state = 'delivered'
     where x.workspace_id = $1 and x.state = 'pending' and x.expires_at > now() and (w.updated_at <= to_timestamp($3 / 1000.0) or x.id = $4::uuid) order by x.id`,
    [ws, connection, t.before ?? 0, t.decision ?? null],
  );
  const done: string[] = [];
  const not: string[] = [];
  for (const r of rows) {
    // Only what the owner could read whole in its notification: one that showed a pointer to the Board is decided there.
    if (!(await shownTexts(tx, ws, String(r.id))).some((v) => v.whole)) {
      not.push(`${sentence(r.text)}: its request was too long to show here`);
      continue;
    }
    const out = await tapDecision(tx, ws, d, { id: String(r.id), digest: String(r.digest), decision: t.answer, by, via: "channel", needShown: false });
    if ("state" in out) done.push(sentence(r.text));
    else not.push(`${sentence(r.text)}: ${out.why}`);
  }
  return [done.length ? `${verb} ${done.length}: ${done.join("; ")}.` : `Nothing was ${verb.toLowerCase()}.`, ...(not.length ? [`Not decided: ${not.join("; ")}.`] : [])].join("\n");
}
