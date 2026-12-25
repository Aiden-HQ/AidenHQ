// Routing's pure rules: what the router does with one logged event, and which teammates a message summons.

// What the router does with one logged event, in this order (rule 0 first). The shell loads the inputs.
export type Teammate = { id: string; key: string; name: string };
export type OpenClaim = { id: string; agent: string; state: "pending" | "filed"; message: string; taskOpen: boolean };
export type RouteInput = {
  // A copy the settle run appended (its `summon_releases` row exists): a host fact, never a worker field.
  released: boolean;
  attests: boolean;
  // The event's source declares a summon reaction and the event is a person's message.
  summonable: boolean;
  // Whether an owner message opening with the agent's name summons it (mail turns this off: a salutation never summons).
  vocative: boolean;
  // The owner's `summon` setting, read in the router's transaction: off opens no new claim (existing ones still hold their lines).
  on: boolean;
  // The agent's own reply coming back (a sent message's id, or the owner's text ending with the signature).
  echo: boolean;
  // `owner`: the logged sender is the owner as the attesting connection verified it (the actor, never the body).
  owner: boolean;
  fields: { from_owner?: unknown; to_agent?: unknown; entry?: unknown; text?: string };
  claims: OpenClaim[];
  roster: Teammate[];
  // The team's sole lead agent's key, when there is one: the default target of the owner's unaddressed message to the bot.
  lead?: string;
};
export type Route =
  | { route: "released" }
  // `declined`: summons are off and this message would have opened a claim.
  | { route: "deliver"; strip: boolean; close: string[]; declined?: true }
  | { route: "echo"; strip: boolean }
  // `ack`: the message names a teammate who already holds the conversation; its line goes to that claim, and it still takes its own 👀.
  // `others`: teammates someone other than the owner also named, after the first: only the first named answers them.
  | { route: "pending"; strip: boolean; attach: string[]; open: Teammate[]; filed: string[]; close: string[]; declined?: true; ack?: true; others?: string[] }
  | { route: "held"; strip: boolean; filed: string[]; close: string[]; declined?: true; ack?: true };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The teammates a message summons, by key: `cc <Name>`, `cc: <Name>`, `@<Name>` (each optionally `@AidenHQ` after the
// name) or a bare `<Name>@AidenHQ`, case-insensitive and word-bounded (a letter or digit of any script is part of a word). With `vocative` (the owner's own words only), a message
// that opens by calling the teammate by name also summons it: `<Name>, …` or `<Name>: …` (after an optional "hey" or "hi").
// A plain mention of a name never summons. At one mention the longest exact name wins: `@Ada Bell` summons Ada Bell, not Ada.
export function matchSummons(text: string, roster: readonly Pick<Teammate, "key" | "name">[], o: { vocative?: boolean } = {}): string[] {
  const at = summonAt(text, roster, o);
  return roster.map((t) => t.key).filter((k) => at.has(k));
}
// Where in the text each summoned teammate is first named (a vocative opening counts as the start).
function summonAt(text: string, roster: readonly Pick<Teammate, "key" | "name">[], o: { vocative?: boolean }): Map<string, number> {
  const word = "[\\p{L}\\p{N}_]";
  const hits: { key: string; at: number; len: number }[] = [];
  const called: string[] = [];
  for (const t of roster) {
    const names = [...new Set([t.name.trim(), t.name.replace(/\s+/g, "")])].filter(Boolean).map((n) => esc(n).replace(/ +/g, "\\s+"));
    if (!names.length) continue;
    const n = `(?:${names.join("|")})`;
    const end = `(?!${word}|[@-]|\\.${word})`;
    const re = new RegExp(`(?:^|[^\\p{L}\\p{N}_@.])(?:cc(?:\\s*:\\s*|\\s+)@?${n}(?:@aidenhq)?|@${n}(?:@aidenhq)?|${n}@aidenhq)${end}`, "giu");
    for (const m of text.matchAll(re)) hits.push({ key: t.key, at: m.index, len: m[0].length });
    if (o.vocative === true && new RegExp(`^\\s*(?:(?:hey|hi)\\s+)?${n}\\s*[,:]`, "iu").test(text)) called.push(t.key);
  }
  const out = new Map<string, number>(called.map((k) => [k, 0]));
  for (const h of hits) if (!hits.some((x) => x.key !== h.key && x.at === h.at && x.len > h.len)) out.set(h.key, Math.min(out.get(h.key) ?? h.at, h.at));
  return out;
}

export function route(i: RouteInput): Route {
  if (i.released) return { route: "released" };
  const f = i.fields;
  // Owner fields from a connection that does not attest are dropped (and recorded); routing goes on without them.
  const strip = !i.attests && (f.from_owner !== undefined || f.to_agent !== undefined || f.entry !== undefined);
  const owner = i.attests && i.owner;
  const reach = i.attests && typeof f.to_agent === "string" && f.to_agent ? f.to_agent : undefined;
  if (i.echo) return { route: "echo", strip };
  if (!i.summonable) return { route: "deliver", strip, close: [] };
  // A filed claim whose task closed no longer holds its conversation.
  const close = i.claims.filter((c) => c.state === "filed" && !c.taskOpen).map((c) => c.id);
  const open = i.claims.filter((c) => !close.includes(c.id));
  const busy = new Set(open.map((c) => c.agent));
  const vocative = owner && i.vocative;
  const summons = owner && !reach ? matchSummons(f.text ?? "", i.roster, { vocative }) : reach === "*" ? matchSummons(f.text ?? "", i.roster, { vocative }) : [];
  // The owner's message to the bot naming no agent is for the team's sole lead, as an unnamed Board chat is, only while no
  // open claim already holds the conversation.
  const named = reach === "*" && owner && !summons.length && i.lead !== undefined && open.length === 0 ? [i.lead] : summons;
  const all = reach && reach !== "*" ? [reach] : named;
  // Someone other than the owner who names several teammates is answered by the first one named in the text.
  const at = summonAt(f.text ?? "", i.roster, { vocative });
  const first = all.length > 1 && !owner ? [...all].sort((a, b) => (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity)).slice(0, 1) : all;
  const others = all.filter((k) => !first.includes(k));
  const keys = first;
  const wanted = i.roster.filter((t) => keys.includes(t.key) && !busy.has(t.id));
  const opens = i.on ? wanted : [];
  // A line reaches every teammate holding the conversation: attached to each pending claim, a comment on each filed task. A
  // person who names several teammates is answered by the first alone, so only that one's claim here takes the line.
  const chosen = new Set(i.roster.filter((t) => first.includes(t.key)).map((t) => t.id));
  const holding = others.length ? open.filter((c) => chosen.has(c.agent)) : open;
  const pending = holding.filter((c) => c.state === "pending").map((c) => c.id);
  const filed = holding.filter((c) => c.state === "filed").map((c) => c.id);
  const declined = wanted.length && !i.on ? { declined: true as const } : {};
  const ack = i.on && i.roster.some((t) => keys.includes(t.key) && busy.has(t.id)) ? { ack: true as const } : {};
  if (opens.length || pending.length) return { route: "pending", strip, attach: pending, open: opens, filed, close, ...declined, ...ack, ...(others.length ? { others } : {}) };
  if (filed.length) return { route: "held", strip, filed, close, ...declined, ...ack };
  return { route: "deliver", strip, close, ...declined };
}

// Who answers a person's message other than the owner's (spec: the three cases), from host facts only. Case 3 (an agent is
// addressed) is `route`'s; this is case 1: the owner is addressed, by a mention in a group or channel, or as the other side of a
// direct message to the owner's own account (no entry point: not an agent's app or address).
export type Addressed = { conversation?: "direct" | "group" | "channel" | null | undefined; mentions_owner?: boolean | null | undefined };
export function ownerAddressed(a: Addressed | undefined, entry: string | undefined): boolean {
  if (!a) return false;
  if (a.conversation === "direct") return entry === undefined;
  return (a.conversation === "group" || a.conversation === "channel") && a.mentions_owner === true;
}
