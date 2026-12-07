import { z } from "zod";
import { recordNotice } from "../events/index.ts";
import { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

// The cutover's last kernel verbs, run against the core's database: the accounts going live at the commit point, and the
// import report told to the owner once the core is open.

async function workspace(store: Store): Promise<WorkspaceId> {
  const { rows } = await store.pool.query("select id from core.workspaces");
  if (rows.length !== 1) throw new Error(`the cutover needs exactly one workspace, found ${rows.length}`);
  return WorkspaceId.parse(rows[0]?.id);
}

/**
 * `aidenhq accounts --live` (reopen step 2, after legacy ingress is disabled): every imported source account goes live, so
 * one consumer per source takes over. Its `live_since` stays legacy's, so the first pass is the gap sync. Repeatable.
 */
export async function accountsLive(store: Store): Promise<number> {
  const ws = await workspace(store);
  const r = await store.pool.query("update core.source_accounts set live = true where workspace_id = $1 and not live and disconnected_at is null", [ws]);
  return r.rowCount ?? 0;
}

const MAX_NAMED = 10;
const MAX_LINE = 160;
/** `aidenhq import --report --post`: what the cutover carried and what it listed, to the owner channel once (keyed). */
export async function postReport(store: Store): Promise<string> {
  const ws = await workspace(store);
  const runs = await store.pool.query("select stage, counts from cutover.runs where workspace_id = $1 and ended_at is not null order by started_at", [ws]);
  const latest = new Map<string, number>();
  for (const r of runs.rows) for (const [step, n] of Object.entries(z.record(z.string(), z.object({ imported: z.number() })).parse(r.counts))) latest.set(step, n.imported);
  const rows = (await store.pool.query("select kind, ref, why from cutover.report where workspace_id = $1 and kind <> 'verify' order by kind, ref", [ws])).rows.map((r) => z.object({ kind: z.string(), ref: z.string(), why: z.string() }).parse(r));
  const kept = rows.filter((l) => l.kind === "archive");
  const listed = rows.filter((l) => l.kind !== "archive");
  const carried = ["tasks", "runs", "events", "obligations"].filter((s) => latest.has(s)).map((s) => `${latest.get(s)} ${s}`).join(", ");
  // Each section is bounded on its own, so neither cuts the other off.
  const lines = (items: typeof rows, line: (l: (typeof rows)[number]) => string) => `${items.slice(0, MAX_NAMED).map((l) => line(l).slice(0, MAX_LINE)).join("\n")}${items.length > MAX_NAMED ? `\n…and ${items.length - MAX_NAMED} more in the import report.` : ""}`;
  const plural = (n: number) => `${n} item${n === 1 ? "" : "s"}`;
  const text = [
    `The move to the new core is done${carried ? `: ${carried} carried` : ""}. Sign in once with your password and authenticator.`,
    kept.length ? `${plural(kept.length)} of legacy data no official module owns ${kept.length === 1 ? "was" : "were"} kept untouched in the AidenHQ data folder (a module's legacy import can read ${kept.length === 1 ? "it" : "them"} from there later), and Aiden reports ${kept.length === 1 ? "it" : "them"} to the product:\n${lines(kept, (l) => `${l.ref}: ${l.why}`)}` : "",
    listed.length ? `${plural(listed.length)} ${listed.length === 1 ? "was" : "were"} not carried as ${listed.length === 1 ? "it was" : "they were"}:\n${lines(listed, (l) => `${l.kind} ${l.ref}: ${l.why}`)}` : "",
  ].filter(Boolean).join("\n\n");
  await store.tx((tx) => recordNotice(tx, ws, { source: "import", key: "report", actor: { kind: "system" }, notice: { kind: "report", text } }));
  return text;
}
