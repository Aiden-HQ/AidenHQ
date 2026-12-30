// A write as its card shows it: the question, the content first, and whether the card shows every argument that will be
// sent. `complete` is what lets Approve work in one tap, so it is true only when each argument is on the card, unshortened
// and readable; anything else (an argument the layout doesn't know, a reference to content held elsewhere, nested data,
// characters that hide or reorder text, a planned write that changes more than once) makes the owner open the full request first. The digest still covers the request.
import { type ChangeWords, changeWords, isMap, outline } from "../../kinds/index.ts";
import type { WriteCard } from "../contract.ts";

/** What the tool declares it sends (`core.tools.sends`): the text argument and who receives it. */
type SendFacts = { content?: string | undefined; recipients: string[] };

type CardInput = { connection: string; tool: string; account: string | null; args: unknown; rendered: unknown; send: SendFacts };

const VALUE_MAX = 500;
const BODY_MAX = 6000;
const BODY_LINES = 120;

// Controls (a tab and a newline aside), bidirectional overrides, zero-width and tag characters.
const HIDDEN_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;
// An argument that names something held elsewhere: the card can't show what it points at.
const REFERENCE_NAME = /(^|_)(ids?|ref|refs|sha)$|[a-z](Ids?|Ref|Sha)$/;
const OPAQUE_VALUE = /^(?=.*\d)[A-Z0-9]{8,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{16,}$/i;

const VERBS = new Set(["add", "archive", "assign", "cancel", "close", "comment", "create", "delete", "deploy", "disable", "enable", "forward", "invite", "label", "merge", "move", "post", "publish", "push", "release", "remove", "rename", "reply", "restore", "revoke", "rotate", "save", "send", "set", "share", "trash", "update", "upload", "write"]);

const NAMES: Record<string, string> = {
  to: "To", cc: "Cc", bcc: "Bcc", subject: "Subject", channel: "Channel", chat: "Chat", attachments: "Attached",
  account: "Account asked for", summary: "What", title: "Title", name: "Name", start: "Starts", end: "Ends", time_zone: "Time zone", timezone: "Time zone",
  timeZone: "Time zone", location: "Where", attendees: "Guests", send_updates: "Guests told", meet: "Video call",
};
function label(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.-]+/g, " ").toLowerCase();
  return Object.hasOwn(NAMES, key) ? NAMES[key]! : words.replace(/^./, (c) => c.toUpperCase());
}

const scalar = (v: unknown): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
const said = (v: string | number | boolean) => (typeof v === "boolean" ? (v ? "Yes" : "No") : String(v));
const unix = (s: string) => s.replace(/\r\n/g, "\n");

const AT = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::00(?:\.0+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
/** A start or end in words, keeping its own offset; a shape this can't say without losing something stays as sent. */
function when(v: string): string {
  const m = AT.exec(v);
  if (!m) return v;
  const [, date, time, zone] = m;
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return v;
  const said = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(day);
  return `${said}${time ? `, ${time}` : ""}${zone ? ` (UTC${zone === "Z" ? "" : zone})` : ""}`;
}

type Shown = { value: string; whole: boolean };
/** One argument as the card writes it: `whole` when that is all of it and nothing in it hides. */
function show(key: string, v: unknown): Shown {
  const items = Array.isArray(v) ? v : [v];
  const plain = items.every((x) => x === null || scalar(x));
  const text = empty(v) ? "(empty)" : plain ? items.map((x) => (scalar(x) ? unix(said(x)) : "(empty)")).join("\n") : outline(v);
  const readable = plain && !HIDDEN_CHARS.test(text)
    // In a list, a line break inside one item would read as two items.
    && !(Array.isArray(v) && items.some((x) => typeof x === "string" && x.includes("\n")))
    && !REFERENCE_NAME.test(key) && !items.some((x) => typeof x === "string" && OPAQUE_VALUE.test(x));
  return text.length > VALUE_MAX ? { value: `${text.slice(0, VALUE_MAX)}…`, whole: false } : { value: text, whole: readable };
}

/** The content, shown in full or cut with the number of lines left out. */
function bodyOf(v: string): { body: string; more: number; whole: boolean } {
  const text = unix(v);
  const lines = text.split("\n");
  if (text.length <= BODY_MAX && lines.length <= BODY_LINES) return { body: text, more: 0, whole: !HIDDEN_CHARS.test(text) };
  const cut = lines.slice(0, BODY_LINES).join("\n").slice(0, BODY_MAX);
  return { body: `${cut}…`, more: Math.max(1, lines.length - cut.split("\n").length), whole: false };
}

/** A recipient as a title names them: the display name of `Name <address>`, unless the name is itself an address. */
function who(address: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(address);
  return m ? (m[1] && !m[1].includes("@") ? m[1] : m[2]!) : address.trim();
}
const listOf = (v: unknown) => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && x.trim() !== "");
const joined = (names: string[]) => (names.length <= 1 ? names[0] ?? "" : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} and ${names.length - 1} others`);

/** A tool's name as words: `gmail_calendar_delete_event` reads "delete event" (the words from its verb on). */
function toolWords(tool: string): { verb: string | null; words: string } {
  const parts = tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.:-]+/).filter(Boolean);
  const at = parts.findIndex((p) => VERBS.has(p));
  const words = (at < 0 ? parts : parts.slice(at)).join(" ");
  return { verb: at < 0 ? null : parts[at]!, words: words.replace(/^./, (c) => c.toUpperCase()) };
}

type Field = WriteCard["fields"][number];

const asking = (title: string, fields: Field[], complete: boolean): WriteCard => ({ layout: "action", title, action: "Approve", waits: "waiting for your approval", check: `Did this go through: ${title}`, fields, body: null, more: 0, complete });

/** A settings change in the words bound to it; the rating and ids bound beside them are the kernel's own. */
const changeCard = (c: ChangeWords): WriteCard =>
  asking(c.title, c.rows.map(({ label, value }) => ({ label, value })), c.rows.every((r) => r.whole && !HIDDEN_CHARS.test(r.value)));

/** A fleet operation's sentence, which the kernel wrote from the live state; the ids it acts on are in the full request. */
function sentenceIn(w: CardInput): string | undefined {
  const bound = w.connection === "core" && isMap(w.args) ? w.args.bound : undefined;
  return isMap(bound) && typeof bound.sentence === "string" ? bound.sentence : undefined;
}

export function writeCard(w: CardInput): WriteCard {
  const change = changeWords(w.connection, w.args);
  if (change) return changeCard(change);
  const sentence = sentenceIn(w);
  if (sentence) return asking(`${clip(sentence.replace(/\.$/, ""), 90)}?`, [{ label: "What it does", value: sentence }], false);
  const account = w.account;
  const { words, verb } = toolWords(w.tool);
  if (!isMap(w.args)) return { layout: "action", title: `${words}?`, action: "Approve", waits: "waiting for your approval", check: `Did “${words}” go through?`, fields: [], body: null, more: 0, complete: false };
  const args: Record<string, unknown> = w.args;
  const keys = Object.keys(args);
  const content = w.send.content && typeof args[w.send.content] === "string" ? w.send.content : undefined;
  // A message is text going to someone. An event is an event though its description is the signed text, and a text with
  // nobody named (an issue's body) is an action.
  const addressed = w.send.recipients.length > 0 || ["to", "channel", "chat"].some((k) => keys.includes(k));
  const layout: WriteCard["layout"] = typeof args.start === "string" && typeof args.end === "string" ? "event" : content && addressed ? "message" : "action";
  // What each layout knows, in the order it shows it; a plain action lists whatever there is.
  const known = layout === "message" ? ["to", "channel", "chat", ...w.send.recipients, "cc", "bcc", "subject", "attachments"]
    : layout === "event" ? ["summary", "title", "name", "start", "end", "time_zone", "timezone", "timeZone", "location", "attendees", "send_updates", "meet"]
    : ["name", "title", "summary"];
  const bodyKey = content ?? (layout === "event" && typeof args.description === "string" ? "description" : undefined);
  // An `account` argument naming the bound account is the From row; any other is shown as an argument.
  const order = [...new Set([...known.filter((k) => keys.includes(k)), ...keys])].filter((k) => k !== bodyKey && !(k === "account" && args.account === account));
  const fields: Field[] = [];
  let complete = !manyWrites(w.rendered);
  for (const key of order) {
    const v = args[key];
    // An empty copy list or attachment list sends nothing, so there is nothing to show.
    if (layout === "message" && empty(v) && ["cc", "bcc", "attachments"].includes(key)) continue;
    const shown = show(key, v);
    // A layout vouches only for the arguments it knows; an attachment's bytes are never on the card.
    if (!shown.whole || (layout !== "action" && key !== "account" && !known.includes(key)) || key === "attachments") complete = false;
    fields.push({ label: label(key), value: key === "attachments" ? attached(v) : layout === "event" && (key === "start" || key === "end") ? when(shown.value) : shown.value });
  }
  if (account) {
    const last = fields.findLastIndex((f) => ["Cc", "Bcc", "To", "Channel", "Chat"].includes(f.label));
    fields.splice(last < 0 ? fields.length : last + 1, 0, { label: layout === "message" ? "From" : "Account", value: account });
    if (HIDDEN_CHARS.test(account)) complete = false;
  }
  // The guests the prepared event invites beyond the arguments: a booking tool that works out its guest itself.
  // Outlook splits its guests over several arguments (optional ones, rooms), each with its own row.
  const asked = new Set([...guestsOf(args), ...Object.values(args).filter(Array.isArray).flat().filter((v) => typeof v === "string").map((v) => v.toLowerCase())]);
  const added = planned(w.rendered).flatMap((r) => (isMap(r) ? guestsOf(r.body) : [])).filter((g) => !asked.has(g) && g !== account?.toLowerCase());
  if (added.length) {
    const shown = show("attendees", added);
    if (!shown.whole) complete = false;
    const guests = fields.find((f) => f.label === NAMES.attendees);
    if (guests) guests.value += `\n${shown.value}`;
    else fields.push({ label: NAMES.attendees!, value: shown.value });
  }
  let body: string | null = null;
  let more = 0;
  if (bodyKey) {
    const b = bodyOf(String(args[bodyKey]));
    ({ body, more } = b);
    if (!b.whole) complete = false;
  }
  if (layout === "message") {
    const to = [...listOf(args.to), ...w.send.recipients.filter((k) => k !== "to" && k !== "cc" && k !== "bcc").flatMap((k) => listOf(args[k])), ...listOf(args.channel), ...listOf(args.chat)];
    const email = typeof args.subject === "string" || args.cc !== undefined || to.some((t) => t.includes("@"));
    const kind = email ? "email" : "message";
    const names = [...new Set([...to, ...listOf(args.cc)].map(who))].filter((n) => !OPAQUE_VALUE.test(n) && !HIDDEN_CHARS.test(n));
    const addressed = names.length ? ` to ${clip(joined(names), 80)}` : "";
    return { layout, title: `Send this ${kind}${addressed}?`, action: "Approve and send", waits: `${kind} waiting for your approval`, check: `Did your ${kind}${addressed} arrive?`, fields, body, more, complete };
  }
  const named = ["summary", "title", "name"].map((k) => args[k]).find((v): v is string => typeof v === "string" && v.trim() !== "" && !HIDDEN_CHARS.test(v));
  const list = keys.map((k) => args[k]).find((v): v is unknown[] => Array.isArray(v) && v.length > 1);
  const what = `${words}${named ? ` “${clip(named, 60)}”` : list ? ` (${list.length})` : ""}`;
  return { layout, title: `${what}?`, action: verb && words.length <= 28 ? words : "Approve", waits: "waiting for your approval", check: `Did this go through: ${what}?`, fields, body, more, complete };
}

/** A module's planned requests that change something: more than the one send the arguments describe is not on the card.
 *  Values inside them are the kernel's plan check's business (recipient and text against the arguments). */
const manyWrites = (rendered: unknown): boolean => planned(rendered).length > 1;

/** The prepared requests that change something. */
function planned(rendered: unknown): unknown[] {
  const requests = isMap(rendered) && Array.isArray(rendered.requests) ? rendered.requests : [];
  return requests.filter((r) => !isMap(r) || r.method !== "GET");
}

/** An event's guests as addresses: plain ones, Google's `email` or Microsoft's `emailAddress.address`. */
function guestsOf(event: unknown): string[] {
  const list = isMap(event) && Array.isArray(event.attendees) ? event.attendees : [];
  return list.flatMap((g: unknown) => {
    const to = isMap(g) ? (isMap(g.emailAddress) ? g.emailAddress.address : g.email) : g;
    return typeof to === "string" ? [to.toLowerCase()] : [];
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Attached files by name and size; the hash and bytes are in the full request. */
function attached(v: unknown): string {
  return (Array.isArray(v) ? v : [v]).map((f) => {
    if (!isMap(f)) return String(f);
    const name = typeof f.name === "string" ? f.name : "file";
    return typeof f.size === "number" ? `${name} · ${Math.max(1, Math.round(f.size / 1024))} KB` : name;
  }).join("\n");
}
