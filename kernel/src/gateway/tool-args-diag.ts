// TEMPORARY (#2415): logs Responses function_call items whose arguments miss a required field or differ between the stream's
// representations, to settle whether the upstream sends empty arguments or Codex misreads them. Removed once the cause is settled.
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "../memory.ts";

const MAX_FILE = 20 * 1024 * 1024;
const MAX_REP = 8 * 1024;
const MAX_EVENTS = 32 * 1024;
const MAX_ITEMS = 64, MAX_DATA = 256 * 1024, MAX_ACC = 64 * 1024;

type Item = { name: string; delta?: string; done?: string; itemDone?: string; completed?: string; events: string[]; bytes: number; dropped?: boolean };
type Json = Record<string, unknown>;

/** `required` names of each function tool in a Responses request body (empty map when it has none). */
export function requiredOf(tools: unknown): Map<string, string[]> | undefined {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const m = new Map<string, string[]>();
  for (const t of tools as Json[]) {
    if (t?.type !== "function" || typeof t.name !== "string") continue;
    const req = (t.parameters as Json | undefined)?.required;
    m.set(t.name, Array.isArray(req) ? req.filter((r): r is string => typeof r === "string") : []);
  }
  return m;
}

/**
 * One SSE event as a line safe to persist: its shape and sizes, never argument text. A credential can be split across two
 * deltas, so no fragment of one is written either — the accumulated form in `args` is redacted whole instead.
 */
const shape = (data: string): Json => {
  try {
    const j = JSON.parse(data) as Json, item = j.item as Json | undefined, e: Json = { type: j.type };
    for (const k of ["item_id", "output_index", "name"]) if (j[k] !== undefined) e[k] = j[k];
    if (typeof j.delta === "string") e.delta_len = j.delta.length;
    if (typeof j.arguments === "string") e.arguments_len = j.arguments.length;
    if (item) {
      e.item_type = item.type;
      if (typeof item.name === "string") e.item_name = item.name;
      if (typeof item.arguments === "string") e.item_arguments_len = item.arguments.length;
    }
    return e;
  } catch { return { type: "unparsed", len: data.length }; }
};

/** Fed the same SSE text the usage tap reads; finish() → the lines to write (one per suspect function_call). */
export function toolArgsTap(required: Map<string, string[]>) {
  const items = new Map<string, Item>(), byIndex = new Map<number, string>();
  let tail = "", event: string[] = [], held = 0, over = false, succeeded = false; // over: this event was too large to read, so deltas it held are lost
  const get = (id: string | undefined, index: unknown, name?: unknown) => {
    const key = id ?? (typeof index === "number" ? byIndex.get(index) : undefined);
    if (!key) return undefined;
    let it = items.get(key);
    if (!it) { if (items.size >= MAX_ITEMS) return undefined; items.set(key, (it = { name: "", events: [], bytes: 0 })); }
    if (typeof name === "string" && name) it.name = name;
    if (typeof index === "number") byIndex.set(index, key);
    return it;
  };
  const keep = (it: Item | undefined, data: string) => { if (it && (it.bytes += data.length) <= MAX_EVENTS) it.events.push(data); };
  // An event too large to read may have carried deltas for any item that already exists; later items' deltas are unaffected.
  const dropDeltas = () => { for (const it of items.values()) it.dropped = true; };
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const take = (data: string) => {
    let j: Json;
    try { j = JSON.parse(data) as Json; } catch { return; }
    const type = j.type, item = j.item as Json | undefined;
    if ((type === "response.completed" || type === "response.incomplete") && !data.includes("function_call")) {
      if (type === "response.completed") succeeded = true;
      return;
    }
    if (!data.includes("function_call")) return;
    if ((type === "response.output_item.added" || type === "response.output_item.done") && item?.type === "function_call") {
      const it = get(str(item.id) ?? str(item.call_id), j.output_index, item.name);
      keep(it, data);
      if (it && type === "response.output_item.done") it.itemDone = str(item.arguments) ?? "";
    } else if (type === "response.function_call_arguments.delta") {
      const it = get(str(j.item_id), j.output_index);
      keep(it, data);
      if (it) { it.delta = (it.delta ?? "") + (str(j.delta) ?? ""); if (it.delta.length > MAX_ACC) { it.delta = it.delta.slice(0, MAX_ACC); it.dropped = true; } }
    } else if (type === "response.function_call_arguments.done") {
      const it = get(str(j.item_id), j.output_index, j.name);
      keep(it, data);
      if (it) it.done = str(j.arguments) ?? "";
    } else if (type === "response.completed" || type === "response.incomplete") {
      if (type === "response.completed") succeeded = true;
      const output = (j.response as Json | undefined)?.output;
      for (const o of Array.isArray(output) ? (output as Json[]) : []) {
        if (o?.type !== "function_call") continue;
        const it = get(str(o.id) ?? str(o.call_id), undefined, o.name);
        if (it) it.completed = str(o.arguments) ?? "";
      }
    }
  };
  const field = (l: string) => {
    if (l.startsWith("data:")) {
      if (over) return;
      if ((held += l.length) > MAX_DATA) { over = true; event = []; dropDeltas(); return; }
      event.push(l.slice(5).replace(/^ /, "").replace(/\r$/, ""));
      return;
    }
    if (l.replace(/\r$/, "") === "") { if (!over && event.length) take(event.join("\n")); event = []; held = 0; over = false; }
  };
  return {
    // Never throws: a diagnostic must not touch forwarding or billing.
    feed(text: string) {
      try {
        const lines = (tail + text).split("\n");
        tail = lines.pop()!;
        if (tail.length > MAX_DATA) { tail = ""; dropDeltas(); }
        for (const l of lines) field(l);
      } catch {}
    },
    finish(): Json[] {
      const out: Json[] = [];
      try { field(tail); field(""); tail = ""; } catch {}
      try {
      for (const it of items.values()) {
        // Only a response that reached response.completed is a finished call; one cut earlier is the caller's partial answer,
        // not evidence of empty arguments.
        if (!succeeded) continue;
        const reps = { delta: it.dropped ? undefined : it.delta, done: it.done, item_done: it.itemDone, completed: it.completed };
        const present = Object.values(reps).filter((v): v is string => v !== undefined);
        if (!present.length) continue;
        const parse = (s: string): Json | undefined => { try { const v = JSON.parse(s); return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined; } catch { return undefined; } };
        const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v);
        const canon = (s: string) => { try { return JSON.stringify(sorted(JSON.parse(s))); } catch { return s; } };
        const need = required.get(it.name) ?? [];
        const missing = new Set<string>();
        for (const s of present) { const o = parse(s); for (const f of need) if (!o || !Object.hasOwn(o, f)) missing.add(f); }
        const disagree = new Set(present.map(canon)).size > 1;
        if (!missing.size && !disagree) continue;
        // A credential in any form (a delta before a done that dropped it, a split across deltas) never reaches the file:
        // the accumulated form is redacted whole, and an event records only its shape, not the text that could carry a part.
        const cut = (s: string | undefined) => (s === undefined ? s : (s.length > MAX_REP ? `${s.slice(0, MAX_REP)}…[cut]` : s));
        const rep = (s: string | undefined) => cut(s === undefined ? undefined : redact(s));
        out.push({ tool: it.name, missing: [...missing], disagree, args: { delta: rep(reps.delta), done: rep(reps.done), item_done: rep(reps.item_done), completed: rep(reps.completed) }, events: it.events.map(shape), events_cut: it.bytes > MAX_EVENTS });
      }
      } catch {}
      return out;
    },
  };
}

/** Appends one JSON line per suspect call; stops past 20 MB. Never throws. */
export function writeToolArgsDiag(file: string, base: Json, lines: Json[]) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    let size = 0;
    try { size = statSync(file).size; } catch {}
    for (const l of lines) {
      if (size >= MAX_FILE) return;
      const s = JSON.stringify({ time: new Date().toISOString(), ...base, ...l }) + "\n";
      appendFileSync(file, s, { mode: 0o600 });
      size += s.length;
    }
  } catch {}
}
