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
type Item = { id?: string; agent: string; task?: string; text: string; source?: string; kind?: string; at?: number; told?: true };

/** A decision always passes, and so does the chief of staff (fleet-admin). Everything else routine is digested, unless the owner
 * is talking on that chat or the message has buttons. A caller-less notice (the kernel's, the board's, the runner's) has no roles:
 * it is routine, so it is digested too. */
export function attend(who: { roles: string[] } | undefined, kind: Kind, o: { conversing: boolean; buttons: boolean }): Attend {
  if (kind === "decision") return { do: "pass" };
  return !(who?.roles ?? []).includes("kernel.fleet-admin") && !o.conversing && !o.buttons ? { do: "digest" } : { do: "pass" };
}

export function queueDigest(store: Store, item: Item, now = Date.now()): void {
  const q = JSON.parse(store.getKv("digest:queue") || "[]") as Item[];
  // One line per item: agent-supplied whitespace and newlines collapse so an item can't forge another agent's line.
  q.push({ id: randomUUID(), agent: clip(item.agent, 60), ...(item.task ? { task: clip(item.task, 40) } : {}), text: clip(item.text, TOLD_MAX), source: item.source ?? "kernel", kind: item.kind ?? "fyi", at: now, ...(item.told ? { told: true as const } : {}) });
  store.setKv("digest:queue", JSON.stringify(q.slice(-100)));
}

export function slotNow(cfg: AttentionConfig, now: number): string | undefined {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: cfg.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
  const hour = DIGEST_HOURS.filter((h) => h <= Number(p.hour)).pop();
  return hour === undefined ? undefined : `${p.year}-${p.month}-${p.day}T${hour}`;
}

const DIGEST_MAX = 3000;
/** A connection line carries its reconnect link whole: clipping would cut off the URL the owner needs. */
const line = (i: Item) => `- ${i.agent}${i.task ? ` · ${i.task}` : ""}: ${i.id?.startsWith("need:") ? i.text : clip(i.text, 300)}`;
/** Sends the queued digest once per slot (timer), in as many messages as it takes to stay under DIGEST_MAX. A message's items leave the queue (and are told) only once it went; a failed send keeps the rest for the next tick. */
export async function flushDigest(store: Store, cfg: AttentionConfig, send: (text: string) => Promise<boolean | "off">, now = Date.now(), needs?: () => Promise<any>): Promise<boolean> {
  const slot = slotNow(cfg, now);
  if (!slot || store.getKv("digest:slot") === slot) return false;
  const q = JSON.parse(store.getKv("digest:queue") || "[]") as Item[];
  // Connections still broken are pulled from the kernel each time the digest is composed (a recovered one is absent); if the kernel can't be read, one line says so. Not queue items: nothing to replay or clear.
  const asked = needs ? await needs().then((l) => l, () => undefined) : [];
  // Each need carries a state key: an unchanged one already in a recent digest is not listed again until it changes or a day passes.
  const needLines = ((asked ?? []) as ({ key?: string; line: string } | string)[]).map((n) => (typeof n === "string" ? { key: n, line: n } : n));
  const extra = (n: { key?: string; line: string }): Item => ({ id: `need:${n.key ?? n.line}`, agent: "AidenHQ", text: n.line, source: "kernel", kind: "fyi" });
  // Lines of this slot a failed attempt already delivered are not sent again.
  const done = JSON.parse(store.getKv("digest:needs-sent") || "{}") as { slot?: string; ids?: string[] };
  const delivered = new Set(done.slot === slot ? done.ids : []);
  // A need told in a digest within a day is suppressed while its key (connection + cause + scope/account) is unchanged.
  const toldNeeds = JSON.parse(store.getKv("digest:needs-told") || "{}") as Record<string, number>;
  const fresh = needLines.filter((n) => !delivered.has(extra(n).id!) && !(typeof toldNeeds[n.key ?? n.line] === "number" && now - toldNeeds[n.key ?? n.line]! < 24 * 60 * 60_000));
  const failed = asked === undefined && q.length ? [{ key: "unreachable", line: "couldn't check connections" }] : [];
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
    if (out === false) return false;
    // Only what was sent goes: a notice queued during the send (or a trim that shifted the queue) stays for the next digest.
    const sent = new Set(b.map((i) => i.id));
    store.setKv("digest:needs-sent", JSON.stringify({ slot, ids: [...delivered, ...b.filter((i) => i.id?.startsWith("need:")).map((i) => i.id)] }));
    for (const i of b) if (i.id?.startsWith("need:")) delivered.add(i.id);
    store.setKv("digest:queue", JSON.stringify((JSON.parse(store.getKv("digest:queue") || "[]") as Item[]).filter((i) => !sent.has(i.id))));
    if (out === true) {
      for (const i of b) if (!i.told) store.told({ source: i.source ?? "kernel", task: i.task, kind: i.kind ?? "fyi", text: clip(i.text, 300) }); // stamped once delivered (notify.ts)
      // A connection need told now is not told again until it changes (a new key) or a day passes; older keys are pruned.
      const seen = JSON.parse(store.getKv("digest:needs-told") || "{}") as Record<string, number>;
      for (const i of b) if (i.id?.startsWith("need:") && i.id !== "need:unreachable") seen[i.id.slice("need:".length)] = now;
      store.setKv("digest:needs-told", JSON.stringify(Object.fromEntries(Object.entries(seen).filter(([, at]) => now - at < 25 * 60 * 60_000))));
    }
  }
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
