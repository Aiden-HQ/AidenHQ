// What both mail connections (Gmail, Outlook) agree on.

/** The header every agent send carries: fixed provenance that a message in the owner's sent mail is an agent's own. */
export const SEND_HEADER = "X-AidenHQ-Token";
/** Fixed, non-secret value written in SEND_HEADER by every agent mail send. */
export const SEND_PROVENANCE = "aidenhq-agent-send";

const NO_REPLY = /^(?:.*[-_.+])?(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?)(?:[-_.+].*)?$/i;

/**
 * Why a message is automated, from its headers (`h`, any case) and its sender's bare address; undefined for a person's mail.
 * `keepLists`: a group delivery to an agent's own address carries list headers and `Precedence: list`, and is kept as the
 * person-to-group mail it is.
 */
export function automatedMail(h: (name: string) => string | undefined, sender: string, keepLists = false): "list" | "bulk" | "auto" | "no-reply" | undefined {
  if (!keepLists && (h("List-Unsubscribe") || h("List-Id"))) return "list";
  if (new RegExp(`^\\s*(bulk|${keepLists ? "" : "list|"}junk)\\b`, "i").test(h("Precedence") ?? "")) return "bulk";
  const auto = h("Auto-Submitted");
  if (auto && !/^\s*no\b/i.test(auto)) return "auto";
  if (NO_REPLY.test(sender.split("@")[0]!.trim())) return "no-reply";
  return undefined;
}
