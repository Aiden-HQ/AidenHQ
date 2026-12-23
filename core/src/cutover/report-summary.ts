// The owner-channel summary of the import report (the full list stays in cutover.report and on the owner's report task).
// Pure: rows in, text out, so the wording is tested at one seam.

type ReportRow = { kind: string; ref: string; why: string };

/** Kinds whose rows ask the owner to do something again, named one by one and listed first. In this order. */
const ACTION_KINDS = ["connection", "secret", "scope", "setting"];

export const MAX_NAMED = 12;
const MAX_LINE = 160;

/** Plain words per kind, [one, many]; the order is the order of the post (what matters to the owner first). */
const LABELS: Record<string, [string, string]> = {
  agent: ["retired agent, kept disabled so its tasks keep an assignee", "retired agents, kept disabled so their tasks keep an assignee"],
  team: ["team whose template is no longer an agent", "teams whose template is no longer an agent"],
  task: ["task moved to the chief of staff because its assignee was retired", "tasks moved to the chief of staff because their assignee was retired"],
  chat: ["chat imported as a task", "chats imported as tasks"],
  "task.project": ["task imported without its project", "tasks imported without their project"],
  "task.blocker": ["task blocker not carried", "task blockers not carried"],
  comment: ["comment deleted in legacy", "comments deleted in legacy"],
  company: ["archived company left out", "archived companies left out"],
  run: ["run left out because its task or agent was not imported", "runs left out because their task or agent was not imported"],
  "run-transcript": ["run imported without its transcript", "runs imported without their transcript"],
  memory: ["memory of an agent that no longer exists", "memories of agents that no longer exist"],
  memory_cut: ["long memory fact shortened", "long memory facts shortened"],
  board_bucket: ["task bucket with no new equivalent", "task buckets with no new equivalent"],
  brief_snoozes: ["set of brief snoozes unreadable", "sets of brief snoozes unreadable"],
  scheduled_move: ["scheduled move with no counterpart", "scheduled moves with no counterpart"],
  "scheduled-move": ["scheduled move with no counterpart", "scheduled moves with no counterpart"],
  schedule: ["schedule not carried", "schedules not carried"],
  reader: ["event reader not carried, moved to the head or with a retention gap", "event readers not carried, moved to the head or with a retention gap"],
  summons: ["wake-up request closed because its task was not carried", "wake-up requests closed because their task was not carried"],
  write: ["outside write not sent or of unknown outcome", "outside writes not sent or of unknown outcome"],
  "kernel-write": ["in-flight write cancelled or of unknown outcome", "in-flight writes cancelled or of unknown outcome"],
  notice: ["notice in flight at the freeze, not sent again", "notices in flight at the freeze, not sent again"],
  spend_task: ["spend total with no imported task", "spend totals with no imported task"],
  account: ["other account dropped", "other accounts dropped"],
  sessions: ["set of sign-in sessions (you sign in once again)", "sets of sign-in sessions (you sign in once again)"],
  local_module: ["local module left off until its port is finished", "local modules left off until their port is finished"],
  app: ["app with what carried and what did not noted", "apps with what carried and what did not noted"],
  host_setting: ["host setting the cutover carries itself", "host settings the cutover carries itself"],
  primer_carried: ["Primer connection carried to this server's own Primer", "Primer connections carried to this server's own Primer"],
  grant: ["tool grant not carried (grant it in Settings if the agent still needs it)", "tool grants not carried (grant them in Settings if the agents still need them)"],
  "module-store": ["module data store not imported", "module data stores not imported"],
  "module-table": ["module table dropped", "module tables dropped"],
  "source-absent": ["module source legacy had no data for (nothing imported; expected if the module never ran)", "module sources legacy had no data for (nothing imported; expected if the modules never ran)"],
  "module-note": ["module import note", "module import notes"],
  "module-work": ["module work item not filed", "module work items not filed"],
  warehouse: ["legacy warehouse that did not exist (no warehouse rows to carry)", "legacy warehouses that did not exist (no warehouse rows to carry)"],
  warehouse_table: ["warehouse table not carried as it was", "warehouse tables not carried as they were"],
  warehouse_history: ["warehouse change log that left some history behind", "warehouse change logs that left some history behind"],
  vault: ["vault secret kept as the new vault had it", "vault secrets kept as the new vault had them"],
  "archive-task": ["archive notice that could not be filed", "archive notices that could not be filed"],
  pairing: ["pairing carried as your identity on a connection", "pairings carried as your identity on a connection"],
  skipped: ["step left legacy rows out for a reason (counted in the import report)", "steps left legacy rows out for a reason (counted in the import report)"],
  check: ["check that found something missing", "checks that found something missing"],
  left_behind: ["part of the move that failed, which Aiden is finishing", "parts of the move that failed, which Aiden is finishing"],
  push_device: ["device carried as a web push subscription", "devices carried as web push subscriptions"],
};

const plain = (kind: string, n: number): string => {
  const l = LABELS[kind];
  return `${n} ${l ? l[n === 1 ? 0 : 1] : `${kind} item${n === 1 ? "" : "s"}`}`;
};

const cut = (line: string) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line);

/** The needs-you section first (named), then the counts by kind in plain words, then where the whole list is. `where` ends the "…" pointers (": <link>", " on the Board", " in the import report."). */
export function summarise(rows: ReportRow[], where: string, max = MAX_NAMED): string {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
  const action = ACTION_KINDS.flatMap((k) => rows.filter((r) => r.kind === k));
  const named = action.slice(0, max).map((r) => `- ${cut(`${r.kind} ${r.ref}: ${r.why}`)}`);
  const more = action.length - max;
  const known = Object.keys(LABELS).filter((k) => counts.has(k) && !ACTION_KINDS.includes(k));
  const unknown = [...counts.keys()].filter((k) => !(k in LABELS) && !ACTION_KINDS.includes(k)).sort();
  const rest = [...known, ...unknown].map((k) => `- ${plain(k, counts.get(k) ?? 0)}`);
  const longRow = rows.some((r) => `${r.kind} ${r.ref}: ${r.why}`.length > MAX_LINE && ACTION_KINDS.includes(r.kind) && action.indexOf(r) < max);
  return [
    action.length
      ? [`Needs you (${action.length}): connect, paste or choose these again.`, ...named, more > 0 ? `…and ${more} more${where}` : longRow ? `…the full list${where}` : ""].filter(Boolean).join("\n")
      : "",
    rest.length ? `Changed from how legacy had it:\n${rest.join("\n")}\nEvery item, one by one${where}` : "",
  ].filter(Boolean).join("\n\n");
}
