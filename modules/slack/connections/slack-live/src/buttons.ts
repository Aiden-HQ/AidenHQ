// One-tap answers on the owner's Slack DM, the same as Telegram's buttons: a press sends the label as the owner's own message
// (`actions`), or claims the open question's wait first (`answer`, the kernel's POST /v1/answers/claim). Only the owner's own user counts.
import type { Message } from "./send.js";
import { once } from "./once.js";
import type { Kv } from "@aidenhq/sdk/sqlite";

const MAX_BUTTONS = 5;
const LABEL_MAX = 75; // Slack's plain_text button limit
const ID = "owner_tap:";

/** Another delivery holds the claim: the buttons stay, and this press is not marked done. */
class Taken extends Error {}

type Tap = { l: string; t?: string; s?: string };

/** The buttons for a message: its `actions` win, else its `answer` (bound to its task and wait). A label Slack can't show as one line, or one whose visible words could differ from the raw label sent as the owner's message (bidi overrides, zero-width or other invisible or look-alike characters): no buttons, the text still goes. */
export function tapBlock(m: Pick<Message, "actions" | "answer" | "head">): Record<string, unknown> | undefined {
  const bound = !m.actions?.length && m.answer && m.head ? { labels: m.answer.options, task: m.head.issue, since: m.answer.since } : undefined;
  const labels = (m.actions?.length ? m.actions : bound?.labels ?? []).map(String);
  // What the owner sees must be what is sent: printable ASCII only, the same visible-label rule Telegram uses.
  if (!labels.length || labels.length > MAX_BUTTONS || labels.some((l) => !l.trim() || l.length > LABEL_MAX || !/^[\x20-\x7E]+$/.test(l))) return undefined;
  const primary = labels.findIndex((l) => /\(recommended\)/i.test(l));
  return {
    type: "actions",
    elements: labels.map((label, i) => ({
      type: "button", action_id: `${ID}${i}`, text: { type: "plain_text", text: label },
      value: JSON.stringify({ l: label, ...(m.head && (bound || m.actions?.length) ? { t: m.head.issue } : {}), ...(bound ? { s: bound.since } : {}) } satisfies Tap),
      ...(i === primary ? { style: "primary" } : {}),
    })),
  };
}

export interface PressDeps {
  owner: () => string | undefined;
  store: Pick<Kv, "get" | "set" | "del">;
  claim: (task: string, since: string, delivery: string) => Promise<"ok" | "stale" | "taken">;
  release: (task: string, since: string, delivery: string) => Promise<void>;
  deliver: (m: { text: string; task?: string; key: string }) => Promise<void>;
  /** Posts to the press's response_url (replace the message, or an ephemeral note). */
  respond: (url: string, body: Record<string, unknown>) => Promise<void>;
}

/** The message with its buttons swapped for one line saying what happened. */
const settled = (message: { blocks?: Record<string, unknown>[]; text?: string } | undefined, line: string) => ({
  replace_original: true,
  text: message?.text ?? line,
  blocks: [...(message?.blocks ?? []).filter((b) => b.type !== "actions"), { type: "context", elements: [{ type: "plain_text", text: line }] }],
});

/** Handles one `block_actions` payload (Socket Mode or HTTP): ignores anyone but the owner and any button that isn't ours. A repeat press shares the first's outcome. */
export function pressHandler(d: PressDeps) {
  const first = once(d.store);
  return async (body: any): Promise<void> => {
    const act = body?.actions?.[0];
    if (body?.type !== "block_actions" || typeof act?.action_id !== "string" || !act.action_id.startsWith(ID)) return;
    const owner = d.owner();
    if (!owner || body.user?.id !== owner) return;
    let tap: Tap;
    try { tap = JSON.parse(act.value); } catch { return; }
    if (typeof tap?.l !== "string") return;
    const url = String(body.response_url ?? "");
    const ts = String(body.container?.message_ts ?? body.message?.ts ?? "");
    if (!ts) return;
    const key = `slack_tap:${body.container?.channel_id ?? body.channel?.id ?? ""}:${ts}`;
    const done = `slack_tap_done:${key}`;
    const choice = `slack_tap_choice:${key}`;
    try {
      await first(key, async () => {
        // The first label delivered under this message's key is the one the kernel records: a retry after an uncertain delivery
        // reuses it, so a later tap on a different option can't be shown as chosen while the kernel returns the first answer.
        let chosen = tap;
        const kept = d.store.get(choice);
        if (kept) { try { chosen = JSON.parse(kept) as Tap; } catch { /* ignore: a corrupt mark: keep this press's label */ } }
        const message = { text: chosen.l, ...(chosen.t ? { task: chosen.t } : {}), key };
        let line = `✓ You chose: ${chosen.l}`;
        if (chosen.t && chosen.s) {
          const claimed = await d.claim(chosen.t, chosen.s, key);
          if (claimed === "taken") throw new Taken();
          if (claimed === "stale") line = "Already answered, or the question changed.";
          else {
            d.store.set(choice, JSON.stringify(chosen));
            // A release that succeeds is a definite failure: the kernel recorded nothing, so the mark goes and the owner's next press
            // uses its own label. A release that fails leaves the outcome unknown, so the mark stays and a retry repeats the first label.
            await d.deliver(message).catch(async (err) => {
              const released = await d.release(chosen.t!, chosen.s!, key).then(() => true).catch(() => false);
              if (released) d.store.del(choice);
              throw err;
            });
          }
        } else {
          d.store.set(choice, JSON.stringify(chosen));
          await d.deliver(message);
        }
        d.store.set(done, line);
      });
    } catch (err) {
      const text = err instanceof Taken ? "Another answer is being sent; try again in a moment." : "That didn't go through. Press the button again.";
      // ignore: a reply is best effort; the outcome is already recorded
      await d.respond(url, { response_type: "ephemeral", replace_original: false, text }).catch(() => undefined);
      return;
    }
    // Every press on the message shows the first one's result; a failed edit leaves the buttons, and the repeat press only redraws.
    // ignore: a reply is best effort; the outcome is already recorded
    await d.respond(url, settled(body.message, d.store.get(done) ?? "✓ Done")).catch(() => undefined);
  };
}
