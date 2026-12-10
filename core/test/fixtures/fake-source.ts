import type { Cursor, FetchFrom, FetchResult, Item, ScopeDecl, StartResult } from "@aidenhq/core-sdk";
import type { SourceCalls } from "../../src/sources/index.ts";

// A scripted vendor behind the `SourceCalls` port: items with a vendor time and a change number, listed by time
// (a time cursor), by change number (a token cursor) or by window (history), a few per page. `script` intercepts the
// next fetches (a dead cursor, a rate limit, a crash, a page with a lost range) and `log` records every call in order.
// `item`, when set, is what the vendor lists for it as is (the captured replay's items); otherwise a message or user row.
export type VItem = { id: string; at: number; scope: string; text?: string; deleted?: boolean; seq: number; item?: Item };
type Intercept = (from: FetchFrom, mode: "live" | "history") => FetchResult | "throw" | undefined | Promise<FetchResult | "throw" | undefined>;

export function fakeVendor(o: { cursor: "time" | "token"; overlapMs: number; pageSize?: number; now: () => Date }) {
  const pageSize = o.pageSize ?? 2;
  const v = {
    items: [] as VItem[],
    seq: 0,
    earliest: 0,
    scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }] as ScopeDecl[],
    script: [] as Intercept[],
    // The next `start`s' answers, taken before the vendor's own.
    startScript: [] as (() => StartResult | undefined)[],
    log: [] as string[],
    add(scope: string, id: string, at: number, text = `text ${id}`, deleted = false) {
      v.items.push({ id, at, scope, text, deleted, seq: ++v.seq });
    },
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const item = (i: VItem) =>
    i.item ??
    (i.scope === "opt"
      ? { at: iso(i.at), table: "users", row: { user_id: i.id, handle: i.text ?? null } }
      : { at: iso(i.at), table: "message", row: { channel_id: i.scope, ts: i.id, text: i.text ?? null, sent_at: iso(i.at), deleted: i.deleted ?? false } });
  const byTime = (a: VItem, b: VItem) => a.at - b.at || a.id.localeCompare(b.id);
  const slice = (list: VItem[], page: string | undefined) => {
    const off = Number(page ?? 0);
    const got = list.slice(off, off + pageSize);
    return { got, done: off + got.length >= list.length, nextPage: String(off + got.length) };
  };
  const calls: SourceCalls = {
    async summonCheck() {
      return "ok";
    },
    async scopes() {
      v.log.push("scopes");
      return v.scopes;
    },
    async start(_src, _account, scope, since): Promise<StartResult> {
      v.log.push(`start:${scope}:${since === "now" ? "now" : since.toISOString()}`);
      const hit = v.startScript.shift()?.();
      if (hit) return hit;
      if (since !== "now" && since.getTime() < v.earliest) return { windowExpired: { earliest: iso(v.earliest) } };
      if (o.cursor === "time") return { kind: "time", high: (since === "now" ? o.now() : since).toISOString() };
      return since === "now" ? { kind: "token", token: String(v.seq) } : { kind: "token", token: String(v.seq), repair: { since: since.toISOString() } };
    },
    async fetch(_src, _account, scope, from, mode): Promise<FetchResult> {
      v.log.push(`fetch:${scope}:${mode}:${JSON.stringify(from)}`);
      const hit = await v.script.shift()?.(from, mode);
      if (hit === "throw") throw new Error("the vendor connection dropped");
      if (hit) return hit;
      const mine = v.items.filter((i) => i.scope === scope);
      if ("until" in from) {
        const list = mine.filter((i) => i.at >= Date.parse(from.since) && i.at < Date.parse(from.until)).sort(byTime);
        const p = slice(list, from.page);
        const next: Cursor = o.cursor === "time" ? { kind: "time", high: from.since, page: p.nextPage } : { kind: "token", token: "history", page: p.nextPage };
        return { page: { items: p.got.map(item), done: p.done, ...(p.done ? {} : { next }) } };
      }
      if ("repair" in from) {
        const list = mine.filter((i) => i.at >= Date.parse(from.repair.since)).sort(byTime);
        const p = slice(list, from.repair.page);
        const next: Cursor = p.done ? { kind: "token", token: from.token } : { kind: "token", token: from.token, repair: { since: from.repair.since, page: p.nextPage } };
        return { page: { items: p.got.map(item), done: p.done, next } };
      }
      if ("token" in from) {
        const list = mine.filter((i) => i.seq > Number(from.token)).sort((a, b) => a.seq - b.seq);
        const p = slice(list, from.page);
        const top = list.at(-1)?.seq ?? Number(from.token);
        const next: Cursor = p.done ? { kind: "token", token: String(top) } : { kind: "token", token: from.token, page: p.nextPage };
        return { page: { items: p.got.map(item), done: p.done, next } };
      }
      const list = mine.filter((i) => i.at >= Date.parse(from.since)).sort(byTime);
      const p = slice(list, from.page);
      const high = Date.parse(from.since) + o.overlapMs;
      // A done listing moves the cursor to the listing time, as a vendor's "changed since" read does.
      const top = Math.max(high, o.now().getTime(), ...list.map((i) => i.at));
      const next: Cursor = p.done ? { kind: "time", high: iso(top) } : { kind: "time", high: iso(high), page: p.nextPage };
      return { page: { items: p.got.map(item), done: p.done, next } };
    },
    async webhook() {
      throw new Error("this vendor pushes nothing");
    },
    async listen() {
      throw new Error("this vendor holds no connection");
    },
  };
  return Object.assign(v, { calls });
}
export type FakeVendor = ReturnType<typeof fakeVendor>;
