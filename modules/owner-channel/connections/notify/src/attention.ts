import { randomUUID } from "node:crypto";
import { clip, TOLD_MAX, type Store, type ToldRow } from "./store.js";
import type { Kind } from "./notify.js";

// Attention control on notify: one digest a day, owner-local, of routine messages. A decision and an urgent alert always pass; the
// chief of staff (role fleet-admin) is never digested.
export interface AttentionConfig {
  timezone: string;
}
/** One digest a day, at 9:00 owner-local: routine, detector, backlog and release notices collect until then. */
export const DIGEST_HOURS = [9];
export type Attend = { do: "pass" } | { do: "digest" };
type Item = { id?: string; agent: string; task?: string; text: string; source?: string; kind?: string; at?: number; told?: true; /** A caller-less notice: kept whole, like it was on a channel (a release notice's notes and link). */ whole?: true };

/** A decision always passes, and so does the chief of staff (fleet-admin). Everything else routine is digested, unless the owner
 * is talking on that chat or the message has buttons. A caller-less notice (the kernel's, the board's, the runner's) has no roles:
 * it is routine, so it is digested too. */
export function attend(who: { roles: string[] } | undefined, kind: Kind, o: { conversing: boolean; buttons: boolean }): Attend {
  if (kind === "decision") return { do: "pass" };
  return !(who?.roles ?? []).includes("kernel.fleet-admin") && !o.conversing && !o.buttons ? { do: "digest" } : { do: "pass" };
}

/** The release a kernel release notice names: `AidenHQ 2026.11.3 is available. …` or `AidenHQ is updated to 2026.11.3 (from …).` */
const releaseOf = (text: string): string | undefined => /^AidenHQ (\S+) is available\.?\s/.exec(text)?.[1] ?? /^AidenHQ is updated to (\S+) \(from /.exec(text)?.[1];

export function queueDigest(store: Store, item: Item, now = Date.now()): void {
  // An item waits until a channel takes it, however long that is: it was already acknowledged to the kernel and is in no told
  // ledger, so dropping it would lose it for good (the board's `notify_recent` lists it as queued meanwhile). Only one already on
  // the owner's chat (`told`) is shed after a day: its chat line stays. One line per item: agent whitespace and newlines collapse
  // so an item can't forge another agent's line, and a caller-less notice is kept whole (its release notes and "Every change"
  // link), never clipped to an agent line's TOLD_MAX.
  const text = item.text.replace(/\s+/g, " ").trim();
  let q = (JSON.parse(store.getKv("digest:queue") || "[]") as Item[]).filter((i) => !i.told || now - (i.at ?? now) < 26 * 60 * 60_000);
  // An install notice supersedes the same release's "is available, it installs tonight": with auto-updates on, a release found after
  // the 9:00 digest installs that night, and the next digest would otherwise say both that it will install and that it has
  // (AidenHQ#2684). The install is the fact; drop the stale line still waiting (an already-sent one stays its told line).
  const installed = /^AidenHQ is updated to /.test(item.text) ? releaseOf(item.text) : undefined;
  if (installed) q = q.filter((i) => !(i.kind === "owner" && releaseOf(i.text) === installed && /^AidenHQ \S+ is available\./.test(i.text)));
  q.push({ id: randomUUID(), agent: clip(item.agent, 60), ...(item.task ? { task: clip(item.task, 40) } : {}), text: item.whole ? text : clip(text, TOLD_MAX), source: item.source ?? "kernel", kind: item.kind ?? "fyi", at: now, ...(item.told ? { told: true as const } : {}), ...(item.whole ? { whole: true as const } : {}) });
  store.setKv("digest:queue", JSON.stringify(q));
}

/** The owner's local date (YYYY-MM-DD): a connection need told in one day's digest is listed again on the next local day, even if
 * daylight saving made the two 9:00 slots 23 hours apart. */
const ownerDate = (cfg: AttentionConfig, now: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: cfg.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

export function slotNow(cfg: AttentionConfig, now: number): string | undefined {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: cfg.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
  const hour = DIGEST_HOURS.filter((h) => h <= Number(p.hour)).pop();
  return hour === undefined ? undefined : `${p.year}-${p.month}-${p.day}T${hour}`;
}

const DIGEST_MAX = 3000;
/** A connection line carries its reconnect link whole: clipping would cut off the URL the owner needs. A caller-less notice is kept
 * whole too; only an agent's own line is clipped (to what a message has room for). */
const line = (i: Item) => `- ${i.agent}${i.task ? ` · ${i.task}` : ""}: ${i.id?.startsWith("need:") || i.whole ? i.text : clip(i.text, 300)}`;
/** Sends the queued digest once per slot (timer), in as many messages as it takes to stay under DIGEST_MAX. A message's items
 * leave the queue (and are told) only once it went; a failed send keeps the rest for the next tick. `sendDigest` splits further
 * for the phone app, whose notification body is cut at 300. */
export async function flushDigest(store: Store, cfg: AttentionConfig, send: (text: string) => Promise<boolean | "off">, now = Date.now(), needs?: () => Promise<any>): Promise<boolean> {
  const slot = slotNow(cfg, now);
  if (!slot || store.getKv("digest:slot") === slot) return false;
  const q = JSON.parse(store.getKv("digest:queue") || "[]") as Item[];
  // Connections still broken are pulled from the kernel each time the digest is composed (a recovered one is absent); if the kernel can't be read, one line says so. Not queue items: nothing to replay or clear.
  const asked = needs ? await needs().then((l) => l, () => undefined) : [];
  // A failed read is not "no connection needs": the day's slot is left unspent so the next tick asks again, rather than the owner
  // missing a reconnect link (or a warning it couldn't be checked) until tomorrow because the kernel happened to be restarting.
  const unchecked = needs !== undefined && asked === undefined;
  // Each need carries a state key: an unchanged one already in a recent digest is not listed again until it changes or a day passes.
  const needLines = ((asked ?? []) as ({ key?: string; line: string } | string)[]).map((n) => (typeof n === "string" ? { key: n, line: n } : n));
  const extra = (n: { key?: string; line: string }): Item => ({ id: `need:${n.key ?? n.line}`, agent: "AidenHQ", text: n.line, source: "kernel", kind: "fyi" });
  // Lines of this slot a failed attempt already delivered are not sent again.
  const done = JSON.parse(store.getKv("digest:needs-sent") || "{}") as { slot?: string; ids?: string[] };
  const delivered = new Set(done.slot === slot ? done.ids : []);
  // A need told in today's digest is suppressed while its key (connection + cause + scope/account) is unchanged; the next
  // owner-local day lists it again.
  const date = ownerDate(cfg, now);
  const toldNeeds = JSON.parse(store.getKv("digest:needs-told") || "{}") as Record<string, string>;
  const fresh = needLines.filter((n) => !delivered.has(extra(n).id!) && toldNeeds[n.key ?? n.line] !== date);
  // The warning that the connections couldn't be checked goes once per slot, with whatever else is going out, and never alone:
  // with nothing to say the slot stays open and the next tick asks again.
  const failed = unchecked && (q.length || fresh.length) && !delivered.has("need:unreachable") ? [{ key: "unreachable", line: "couldn't check connections" }] : [];
  const items = [...q, ...fresh.map(extra), ...failed.map(extra)];
  const batches: Item[][] = [];
  for (const i of items) {
    const b = batches.at(-1);
    if (b && [...b, i].map(line).join("\n").length <= DIGEST_MAX) b.push(i);
    else batches.push([i]);
  }
  for (const [n, b] of batches.entries()) {
    const head = `Digest${batches.length > 1 ? ` (${n + 1}/${batches.length})` : ""}: ${b.length} update${b.length > 1 ? "s" : ""}`;
    const out = await send(`${head}\n\n${b.map(line).join("\n")}`);
    // No channel is set up: hold the items for the next tick (a channel added within a day still gets them), never clear them unheard.
    if (out === "off") return false;
    if (out === false) return false;
    // Only what was sent goes: a notice queued during the send (or a trim that shifted the queue) stays for the next digest.
    const sent = new Set(b.map((i) => i.id));
    store.setKv("digest:needs-sent", JSON.stringify({ slot, ids: [...delivered, ...b.filter((i) => i.id?.startsWith("need:")).map((i) => i.id)] }));
    for (const i of b) if (i.id?.startsWith("need:")) delivered.add(i.id);
    store.setKv("digest:queue", JSON.stringify((JSON.parse(store.getKv("digest:queue") || "[]") as Item[]).filter((i) => !sent.has(i.id))));
    if (out === true) {
      for (const i of b) if (!i.told) store.told({ source: i.source ?? "kernel", task: i.task, kind: i.kind ?? "fyi", text: i.whole ? i.text : clip(i.text, 300) }); // stamped once delivered (notify.ts)
      // A connection need told now is not told again until it changes (a new key) or a day passes; older keys are pruned.
      const seen = JSON.parse(store.getKv("digest:needs-told") || "{}") as Record<string, string>;
      for (const i of b) if (i.id?.startsWith("need:") && i.id !== "need:unreachable") seen[i.id.slice("need:".length)] = date;
      const keep = new Set([date]);
      store.setKv("digest:needs-told", JSON.stringify(Object.fromEntries(Object.entries(seen).filter(([, d]) => keep.has(d)))));
    }
  }
  if (unchecked) return false; // the connection check failed: leave the slot open so the next tick retries it
  store.setKv("digest:slot", slot);
  return items.length > 0;
}

/** Digest lines the kernel's connection state used to queue (before the digest pulled them): dropped, so none repeats or goes stale. */
export function dropQueuedNeeds(store: Store): void {
  const q = JSON.parse(store.getKv("digest:queue") || "[]") as Item[];
  const keep = q.filter((i) => !(i.source === "kernel" && / isn't connected \(.*\)(, and work is waiting on it)?: https?:\/\//.test(i.text)));
  if (keep.length !== q.length) store.setKv("digest:queue", JSON.stringify(keep));
}

export const waitingDigest = (store: Store): (Omit<ToldRow, "id"> & { queued: true })[] =>
  (JSON.parse(store.getKv("digest:queue") || "[]") as Item[]).filter((i) => !i.told).map((i) => ({ at: i.at ?? 0, source: i.source ?? "kernel", task: i.task ?? null, kind: i.kind ?? "fyi", text: i.text, queued: true as const }));
