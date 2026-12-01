import type { Rec } from "./records.ts";

/**
 * A reply in a conversation the owner didn't open: summon.ts writes "Opened by <name>, not the owner…" as the card's first detail
 * for exactly those, and nothing of it for one the owner summoned. The one write whose outbound disclosure check the owner decides.
 */
export const colleagueReply = (r: Pick<Rec, "kind" | "card">) => r.kind === "conversation.reply" && /Opened by .*not the owner/.test(r.card.details ?? "");
