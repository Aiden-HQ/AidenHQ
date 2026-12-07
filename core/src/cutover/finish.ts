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
/** `aidenhq import --report --post`: what the cutover carried and what it listed, to the owner channel once (keyed). */
export async function postReport(store: Store): Promise<string> {
  const ws = await workspace(store);
  const runs = await store.pool.query("select stage, counts from cutover.runs where workspace_id = $1 and ended_at is not null order by started_at", [ws]);
  const latest = new Map<string, number>();
  for (const r of runs.rows) for (const [step, n] of Object.entries(z.record(z.string(), z.object({ imported: z.number() })).parse(r.counts))) latest.set(step, n.imported);
  const listed = (await store.pool.query("select kind, ref, why from cutover.report where workspace_id = $1 and kind <> 'verify' order by kind, ref", [ws])).rows.map((r) => z.object({ kind: z.string(), ref: z.string(), why: z.string() }).parse(r));
  const carried = ["tasks", "runs", "events", "obligations"].filter((s) => latest.has(s)).map((s) => `${latest.get(s)} ${s}`).join(", ");
  const named = listed.slice(0, MAX_NAMED).map((l) => `${l.kind} ${l.ref}: ${l.why}`);
  const text = [
    `The move to the new core is done${carried ? `: ${carried} carried` : ""}. Sign in once with your password and authenticator.`,
    listed.length ? `${listed.length} item${listed.length === 1 ? "" : "s"} were not carried as they were:\n${named.join("\n")}${listed.length > MAX_NAMED ? `\n…and ${listed.length - MAX_NAMED} more in the import report.` : ""}` : "",
  ].filter(Boolean).join("\n\n").slice(0, 4_000);
  await store.tx((tx) => recordNotice(tx, ws, { source: "import", key: "report", actor: { kind: "system" }, notice: { kind: "report", text } }));
  return text;
}
