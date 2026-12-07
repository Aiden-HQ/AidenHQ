import { createHash } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { serverManagerTools } from "./tools.ts";
import { isMap } from "./store.ts";

// Server upkeep runs in code, as legacy's service did: the `due` source asks the schedule every 15 minutes (the checks a
// due slot needs run here, with no model), and only a pass with a run due or a note for the owner becomes a row. That row
// announces `server_manager.due` once, and its subscriber files one task for the Server Manager to make the runs and tell
// the owner, so a model runs only when there is something to do.
export const AGENT = "server-manager";
const SOURCE = "due";
const SCOPE = "schedule";
const EVERY_MS = 15 * 60_000;

export const DUE_DECL = {
  name: SOURCE,
  tables: [
    {
      name: "pass",
      key: ["source", "id"],
      cols: { source: "text", id: "text", due: "jsonb", notes: "jsonb" },
      announce: { kind: "server_manager.due", resource: "id" },
      requiredBy: ["server-manager"],
    },
  ],
  cursor: "time",
  historyDays: 0,
  everyMs: EVERY_MS,
};

// One pass: the schedule's answer, as one row when it has anything; a `replace` retires the earlier passes' rows.
async function fetchDue(ctx: HostApi) {
  const now = new Date().toISOString();
  const r = await serverManagerTools.server_manager_due(undefined, ctx);
  const due = Array.isArray(r.due) ? r.due : [];
  const notes = Array.isArray(r.notes) ? r.notes.filter((n): n is string => typeof n === "string") : [];
  const id = createHash("sha256").update(`${now}\n${JSON.stringify({ due, notes })}`).digest("hex").slice(0, 32);
  const rows = due.length || notes.length ? [{ at: now, table: "pass", row: { source: SCOPE, id, due, notes } }] : [];
  return {
    page: {
      items: [...rows, { at: now, replace: { table: "pass", where: { source: SCOPE }, keys: rows.map((x) => ({ source: SCOPE, id: x.row.id })) } }],
      done: true,
      next: { kind: "time", high: now },
    },
  };
}

export const source = (rest: string, input: unknown, ctx: HostApi): unknown => {
  const op = rest.slice(rest.indexOf(".") + 1);
  if (op === "decl") return { decl: DUE_DECL, listen: false };
  if (op === "scopes") return [{ scope: SCOPE, retire: "keep", requiredBy: ["server-manager"] }];
  if (op === "start") {
    const since = isMap(input) && typeof input.since === "string" && input.since !== "now" ? input.since : new Date().toISOString();
    return { kind: "time", high: since };
  }
  if (op === "fetch") return fetchDue(ctx);
  throw new Error(`server-manager has no source op ${op}`);
};

type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";

/** The task a pass owes: the exact runs to ask for and the notes to tell the owner. */
export function taskFor(id: string, due: unknown[], notes: string[]): { title: string; body: string } {
  const machines = [...new Set(due.flatMap((d) => (isMap(d) && typeof d.machine === "string" ? [d.machine] : [])))];
  const title = due.length ? `Server upkeep: ${machines.join(", ")}` : "Server upkeep: notes for the owner";
  const runs = due.map((d) => `- maintenance_run ${JSON.stringify(isMap(d) ? d.run : d)}`);
  const body = [
    due.length ? `Runs due now. Call maintenance_run once with exactly each input below, then tell the owner in one plain line what each did:\n${runs.join("\n")}` : "",
    notes.length ? `Tell the owner each of these in one plain line:\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
    `Pass ${id}.`,
  ].filter(Boolean).join("\n\n");
  return { title: title.slice(0, 200), body };
}

/** One task per announced pass, keyed to the event that announced it; a batch delivered again returns what it did. */
export async function onDue(input: unknown, ctx: HostApi) {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  return ctx.db.tx(async ({ query }) => {
    const out: Record<string, unknown>[] = [];
    for (const e of events) {
      const prior = (await query("select effects from deliveries where position = $1", [e.position])).rows[0];
      if (prior) {
        out.push(...(Array.isArray(prior.effects) ? prior.effects.filter(isMap) : []));
        continue;
      }
      const body = isMap(e.body) ? e.body : {};
      const d = isMap(body.data) ? body.data : {};
      const id = typeof d.id === "string" ? d.id : "";
      const due = Array.isArray(d.due) ? d.due : [];
      const notes = Array.isArray(d.notes) ? d.notes.filter((n): n is string => typeof n === "string") : [];
      const mine: Record<string, unknown>[] = [];
      if (id && (due.length || notes.length)) {
        const t = taskFor(id, due, notes);
        mine.push({ position: e.position, kind: "create_task", agent: AGENT, title: t.title, body: t.body, markers: [`due:${id}`] });
      }
      await query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
}
