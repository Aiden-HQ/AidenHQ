import { z } from "zod";
import { taskIdentifier } from "../board/index.ts";
import type { Engine } from "../engine/index.ts";
import { recordNotice } from "../events/index.ts";
import { UserId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { createTask, type WorkDeps } from "../work/index.ts";
import { MAX_NAMED, summarise } from "./report-summary.ts";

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

// The CLI has no engine, and the report task goes to a person: `createTask` never enqueues or spawns for a `{ user }`
// assignee, so an engine reached here is a bug. Refusing loudly keeps one from starting unnoticed.
const noEngine: Engine = {
  spawn: async () => {
    throw new Error("the import report files an owner task, which starts no run");
  },
  signal: async () => {
    throw new Error("the import report files an owner task, which starts no run");
  },
  cancel: async () => {
    throw new Error("the import report files an owner task, which starts no run");
  },
};

const REPORT_TITLE = "Move to the new core: what wasn't carried";
type Row = { kind: string; ref: string; why: string };

/** A fenced block no row can close: the Board renders the body as Markdown, so report values stay literal instead of becoming HTML or formatting. */
function literal(lines: string[]): string {
  const text = lines.join("\n");
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** Every row under one heading per kind, in the report's own `kind, ref` order: no cap here, the task holds the whole list. */
function reportBody(rows: Row[]): string {
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.kind, [...(groups.get(r.kind) ?? []), r]);
  const sections = [...groups].map(([kind, items]) => `## ${kind}\n\n${literal(items.map((r) => `${r.ref}: ${r.why}`))}`);
  return [
    "These are the import report's items from the move to the new core, except its `verify` findings, grouped by kind; each line says what the import did with that item. The `archive` group was kept untouched in the AidenHQ data folder rather than dropped, and a module's legacy import can read it from there later.",
    ...sections,
  ].join("\n\n");
}

/** The report task's Board page; without `AIDENHQ_BOARD_ORIGIN` (the runtime's own value) there is none to name. */
const boardLink = (number: number) => (process.env.AIDENHQ_BOARD_ORIGIN ? `${process.env.AIDENHQ_BOARD_ORIGIN}/#/t/${taskIdentifier(number)}` : undefined);

const MAX_KEPT = 10;
const MAX_KEPT_LINE = 160;
/** The owner notice's own limit (`OwnerNotice` in events), less room for the closing pointer. */
const NOTICE_MAX = 3800;
/** `aidenhq import --report --post`: what the cutover carried and what it listed, to the owner channel once (keyed). */
export async function postReport(store: Store, deps?: WorkDeps): Promise<string> {
  const ws = await workspace(store);
  const work = deps ?? { engine: noEngine, now: () => new Date(), attests: () => false };
  const runs = await store.pool.query("select stage, counts from cutover.runs where workspace_id = $1 and ended_at is not null order by started_at", [ws]);
  const latest = new Map<string, number>();
  for (const r of runs.rows) for (const [step, n] of Object.entries(z.record(z.string(), z.object({ imported: z.number() })).parse(r.counts))) latest.set(step, n.imported);
  const rows = (await store.pool.query("select kind, ref, why from cutover.report where workspace_id = $1 and kind <> 'verify' order by kind, ref", [ws])).rows.map((r) => z.object({ kind: z.string(), ref: z.string(), why: z.string() }).parse(r));
  const kept = rows.filter((l) => l.kind === "archive");
  const listed = rows.filter((l) => l.kind !== "archive");
  const carried = ["tasks", "runs", "events", "obligations"].filter((s) => latest.has(s)).map((s) => `${latest.get(s)} ${s}`).join(", ");
  // One owner notice holds at most NOTICE_MAX characters: named rows shrink until the whole post fits, and the counts, which
  // are bounded by the number of kinds, always stay.
  const text = (where: string) => {
    const plural = (n: number) => `${n} item${n === 1 ? "" : "s"}`;
    for (const max of [MAX_NAMED, 8, 4, 2, 0]) {
      const shown = Math.min(max, MAX_KEPT);
      const clipped = kept.slice(0, shown).some((l) => `${l.ref}: ${l.why}`.length > MAX_KEPT_LINE);
      const out = [
        `The move to the new core is done${carried ? `: ${carried} carried` : ""}. Sign in once with your password and authenticator.`,
        kept.length ? `${plural(kept.length)} of legacy data no official module owns ${kept.length === 1 ? "was" : "were"} kept untouched in the AidenHQ data folder (a module's legacy import can read ${kept.length === 1 ? "it" : "them"} from there later):\n${kept.slice(0, shown).map((l) => `${l.ref}: ${l.why}`.slice(0, MAX_KEPT_LINE)).join("\n")}${kept.length > shown ? `\n…and ${kept.length - shown} more${where}` : clipped ? `\n…the full list${where}` : ""}` : "",
        listed.length ? summarise(listed, where, max) : "",
      ].filter(Boolean).join("\n\n");
      if (out.length <= NOTICE_MAX) return out;
      if (max === 0) return `${out.slice(0, 3990)}…`;
    }
    throw new Error("unreachable");
  };
  let posted = "";
  await store.tx(async (tx) => {
    // The owner's own copy of the list. It is filed here, before the notice, so a retried `finish` reuses the same task and
    // the notice's text names it; the effect key makes the second run return the recorded task instead of filing another.
    // The owner's copy is the only place past the cap: name its page, else say it is on the Board; with no owner at all the
    // post keeps the old wording pointing at the report itself.
    const owner = (await tx.query("select id from core.users where workspace_id = $1 and role = 'owner'", [ws])).rows[0];
    let where = " in the import report.";
    if (owner) {
      const id = await createTask({ ...work, tx, ws }, {
        title: REPORT_TITLE,
        body: reportBody(rows),
        assignee: { user: UserId.parse(owner.id) },
        by: { kind: "system" },
        authority: "owner",
        effect: { key: "import:report-task", item: "import:report-task" },
      });
      const link = boardLink(z.coerce.number().parse((await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, id])).rows[0]?.number));
      where = link ? `: ${link}` : " on the Board";
    }
    posted = text(where);
    await recordNotice(tx, ws, { source: "import", key: "report", actor: { kind: "system" }, notice: { kind: "report", text: posted } });
  });
  return posted;
}
