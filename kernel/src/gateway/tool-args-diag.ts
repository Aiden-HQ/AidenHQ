// TEMPORARY (#2415): logs Responses function_call items whose arguments miss a required field or differ between the stream's
// representations, to settle whether the upstream sends empty arguments or Codex misreads them. Removed once the cause is settled.
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_FILE = 20 * 1024 * 1024;
const MAX_REP = 8 * 1024;
const MAX_EVENTS = 32 * 1024;

type Item = { name: string; delta?: string; done?: string; itemDone?: string; completed?: string; events: string[]; bytes: number };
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

/** Fed the same SSE text the usage tap reads; finish() → the lines to write (one per suspect function_call). */
export function toolArgsTap(required: Map<string, string[]>) {
  const items = new Map<string, Item>(), byIndex = new Map<number, string>();
  let tail = "", event: string[] = [];
  const get = (id: string | undefined, index: unknown, name?: unknown) => {
    const key = id ?? (typeof index === "number" ? byIndex.get(index) : undefined);
    if (!key) return undefined;
    let it = items.get(key);
    if (!it) items.set(key, (it = { name: "", events: [], bytes: 0 }));
    if (typeof name === "string" && name) it.name = name;
    if (typeof index === "number") byIndex.set(index, key);
    return it;
  };
  const keep = (it: Item | undefined, data: string) => { if (it && (it.bytes += data.length) <= MAX_EVENTS) it.events.push(data); };
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const take = (data: string) => {
    if (!data.includes("function_call")) return;
    let j: Json;
    try { j = JSON.parse(data) as Json; } catch { return; }
    const type = j.type, item = j.item as Json | undefined;
    if ((type === "response.output_item.added" || type === "response.output_item.done") && item?.type === "function_call") {
      const it = get(str(item.id) ?? str(item.call_id), j.output_index, item.name);
      keep(it, data);
      if (it && type === "response.output_item.done") it.itemDone = str(item.arguments) ?? "";
    } else if (type === "response.function_call_arguments.delta") {
      const it = get(str(j.item_id), j.output_index);
      keep(it, data);
      if (it) it.delta = (it.delta ?? "") + (str(j.delta) ?? "");
    } else if (type === "response.function_call_arguments.done") {
      const it = get(str(j.item_id), j.output_index, j.name);
      keep(it, data);
      if (it) it.done = str(j.arguments) ?? "";
    } else if (type === "response.completed" || type === "response.incomplete") {
      for (const o of ((j.response as Json | undefined)?.output as Json[] | undefined) ?? []) {
        if (o?.type !== "function_call") continue;
        const it = get(str(o.id) ?? str(o.call_id), undefined, o.name);
        if (it) it.completed = str(o.arguments) ?? "";
      }
    }
  };
  const field = (l: string) => {
    if (l.startsWith("data:")) { event.push(l.slice(5).replace(/^ /, "").replace(/\r$/, "")); return; }
    if (l.replace(/\r$/, "") === "") { if (event.length) take(event.join("\n")); event = []; }
  };
  return {
    feed(text: string) {
      const lines = (tail + text).split("\n");
      tail = lines.pop()!;
      for (const l of lines) field(l);
    },
    finish(): Json[] {
      field(tail); field(""); tail = "";
      const out: Json[] = [];
      for (const it of items.values()) {
        const reps = { delta: it.delta, done: it.done, item_done: it.itemDone, completed: it.completed };
        const present = Object.values(reps).filter((v): v is string => v !== undefined);
        if (!present.length) continue;
        const parse = (s: string): Json | undefined => { try { const v = JSON.parse(s); return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined; } catch { return undefined; } };
        const canon = (s: string) => { try { return JSON.stringify(JSON.parse(s)); } catch { return s; } };
        const need = required.get(it.name) ?? [];
        const missing = new Set<string>();
        for (const s of present) { const o = parse(s); for (const f of need) if (!o || !(f in o)) missing.add(f); }
        const disagree = new Set(present.map(canon)).size > 1;
        if (!missing.size && !disagree) continue;
        const cut = (s: string | undefined) => (s !== undefined && s.length > MAX_REP ? `${s.slice(0, MAX_REP)}…[cut]` : s);
        out.push({ tool: it.name, missing: [...missing], disagree, args: { delta: cut(reps.delta), done: cut(reps.done), item_done: cut(reps.item_done), completed: cut(reps.completed) }, events: it.events, events_cut: it.bytes > MAX_EVENTS });
      }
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
