import { z } from "zod";
import { changeWords } from "../kinds/index.ts";

// Approve and Reject go only beside the whole request: its text must fit one phone notification (as a JSON string).
const WHOLE_BYTES = 2_400;
export const fitsNotice = (text: string): boolean => Buffer.byteLength(JSON.stringify(text)) <= WHOLE_BYTES;
// What each vendor request does: its method and address, then its query and body unless the body is the arguments
// themselves (a planner may add fields the arguments don't name, such as a series' start and end). A request of another
// shape is shown whole.
const Sent = z.object({ requests: z.array(z.unknown()) });
const Hop = z.object({ method: z.string(), path: z.string(), query: z.unknown().optional(), body: z.unknown().optional() });
function sends(rendered: unknown, args: unknown): string {
  const r = Sent.safeParse(rendered);
  if (!r.success) return JSON.stringify(rendered) ?? "null";
  const same = JSON.stringify(args);
  return r.data.requests
    .map((q) => {
      const h = Hop.safeParse(q);
      if (!h.success) return JSON.stringify(q) ?? "null";
      const query = h.data.query === undefined ? "" : ` ${JSON.stringify(h.data.query)}`;
      const body = h.data.body === undefined || JSON.stringify(h.data.body) === same ? "" : ` ${JSON.stringify(h.data.body)}`;
      return `${h.data.method} ${h.data.path}${query}${body}`;
    })
    .join("; ");
}

/**
 * A decision notice's text on a channel: the kernel's summary, the reviewer's reason (from `decision.opened`: the
 * decision's own `reason` column takes the owner's word once decided) and the request whole (the arguments,
 * the account, and what each vendor request does), or a pointer to the Board when it won't
 * fit one notification (`whole: false`, so no buttons). A phone's tap is checked against this same text.
 */
export function decisionText(summary: string, w: { connection: string; args: unknown; rendered: unknown; account: string | null; reason: string | null }): { text: string; whole: boolean } {
  const on = w.account && w.account !== "default" ? ` (account ${w.account})` : "";
  const why = w.reason ? `${summary}\nWhy it needs you: ${w.reason.slice(0, 1_000)}` : summary;
  const change = changeWords(w.connection, w.args);
  const request = change?.rows.every((r) => r.whole) ? `${change.title}\n${change.rows.map((r) => `${r.label}: ${r.value}`).join("\n")}` : `Request${on}: ${JSON.stringify(w.args) ?? "null"}`;
  const sent = w.rendered === null || w.rendered === undefined ? "" : `\nSends: ${sends(w.rendered, w.args)}`;
  const whole = `${why}\n${request}${sent}`;
  return fitsNotice(whole) ? { text: whole, whole: true } : { text: `${why}\nThe request is too long for a notification: open it on the Board to read it and decide.`, whole: false };
}

