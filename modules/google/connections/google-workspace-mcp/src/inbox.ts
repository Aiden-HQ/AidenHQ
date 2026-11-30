// What the mail feed (mailfeed.ts) knows about a message before any model reads it: Gmail's noise categories, automated mail, Cc-only, and the header every agent send carries.

const NO_REPLY = /^(?:.*[-_.+])?(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?)(?:[-_.+].*)?$/i;

const CATEGORIES: Record<string, string> = {
  CATEGORY_PROMOTIONS: "category:promotions",
  CATEGORY_SOCIAL: "category:social",
  CATEGORY_UPDATES: "category:updates",
  CATEGORY_FORUMS: "category:forums",
};

export function category(labelIds: readonly string[] | undefined): string | undefined {
  for (const label of labelIds ?? []) if (CATEGORIES[label]) return CATEGORIES[label];
  return undefined;
}

export function automated(h: (name: string) => string | undefined, keepLists = false): "list" | "bulk" | "auto" | "no-reply" | undefined {
  // keepLists: a group delivery to an agent's own address (reach.ts) carries list headers and `Precedence: list`: kept, as the person-to-group mail it is.
  if (!keepLists && (h("List-Unsubscribe") || h("List-Id"))) return "list";
  if (new RegExp(`^\\s*(bulk|${keepLists ? "" : "list|"}junk)\\b`, "i").test(h("Precedence") ?? "")) return "bulk";
  const auto = h("Auto-Submitted");
  if (auto && !/^\s*no\b/i.test(auto)) return "auto";
  const addr = /<([^>]+)>/.exec(h("From") ?? "")?.[1] ?? h("From") ?? "";
  if (NO_REPLY.test(addr.split("@")[0]!.trim())) return "no-reply";
  return undefined;
}

export const addresses = (s: string | undefined) => new Set((s ?? "").toLowerCase().match(/[^\s<>,;:"']+@[^\s<>,;:"']+/g) ?? []);

export function ccOnly(me: string, to: string | undefined, cc: string | undefined): boolean {
  const m = me.toLowerCase();
  return addresses(cc).has(m) && !addresses(to).has(m);
}

/** The header every agent send carries (reach.ts SendLedger): its token, durable provenance that a message is an agent's own. */
export const SEND_HEADER = "X-AidenHQ-Token";

/** Gmail's search for mail to, cc'd to or delivered to any of `addresses` (groups and aliases, the owner's own sent mail too): the one classification of "an agent's mail". */
export function agentQuery(addresses: readonly string[]): string {
  return `{${addresses.flatMap((a) => [`to:${a}`, `cc:${a}`, `deliveredto:${a}`]).join(" ")}}`;
}
