import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import { nanoToUsd, dayTotals, spendCutoff, wholeLifeSubject } from "./decide.ts";
import { KIND, listed, mapped } from "./idmap.ts";
import { openSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// E8-4: the legacy ledger's totals become `core.spend_imported`, so the day, month and task limits keep counting across
// the cutover instead of resetting mid-month. Per day and agent for the last 62 days, and per open task for its whole-life
// cap. The legacy `spend_day.agent` is the Paperclip agent id (the gateway stamps the run's agent), '' for none.

const STORE = "data/kernel/kernel.db";
const DayRow = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), agent: z.string(), kind: z.string(), nano: z.number() });
const TaskRow = z.object({ subject: z.string(), nano: z.number() });
const Status = z.object({ status: z.string() });

export async function spendFinal(ctx: StepCtx): Promise<Counts> {
  const { owner, ws, now } = ctx;
  const db = openSqlite(ctx.src.root, STORE);
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  if (!db) return counts;
  const drop = (why: string) => (counts.dropped[why] = (counts.dropped[why] ?? 0) + 1);
  try {
    const days = dayTotals(db.rows(DayRow, "select day, agent, kind, nano from spend_day"), spendCutoff(now()));
    const tasks = db.rows(TaskRow, "select subject, nano from spend_task");
    counts.legacy = days.length + tasks.length;
    await owner.tx(async (tx) => {
      // Agents the new core does not know all fold into the one row with no agent: they still count toward the day and month.
      const rows = new Map<string, { day: string; agent: string | null; nano: number }>();
      for (const d of days) {
        const agent = (d.agent ? await mapped(tx, ws, KIND.agent, d.agent) : undefined) ?? null;
        const k = `${d.day}\u0000${agent}`;
        const row = rows.get(k) ?? { day: d.day, agent, nano: 0 };
        row.nano += d.nano;
        rows.set(k, row);
      }
      for (const r of rows.values()) {
        await tx.query(
          `insert into core.spend_imported (workspace_id, day, agent_id, task_id, usd) values ($1, $2, $3, null, $4)
           on conflict (workspace_id, day, agent_id, task_id) do update set usd = excluded.usd`,
          [ws, r.day, r.agent, nanoToUsd(r.nano)],
        );
      }
      // Each legacy day total is in its row: agents the new core does not know share the row with no agent.
      counts.imported += days.length;
      const today = now().toISOString().slice(0, 10);
      for (const t of tasks) {
        if (!wholeLifeSubject(t.subject)) {
          drop("standing_task");
          continue;
        }
        const task = await mapped(tx, ws, KIND.task, t.subject);
        const status = task ? Status.parse((await tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [ws, task])).rows[0]) : undefined;
        if (!task || !status || !["open", "waiting_owner"].includes(status.status)) {
          drop(task ? "closed_task" : "unmapped_task");
          if (!task) await listed(tx, WorkspaceId.parse(ws), "final", { kind: "spend_task", ref: t.subject, why: "no imported task for this spend subject; its total is not carried" });
          continue;
        }
        // One whole-life row per task, whatever day a re-run lands on: the task cap sums every row of the task.
        await tx.query("delete from core.spend_imported where workspace_id = $1 and task_id = $2 and agent_id is null", [ws, task]);
        await tx.query("insert into core.spend_imported (workspace_id, day, agent_id, task_id, usd) values ($1, $2, null, $3, $4)", [ws, today, task, nanoToUsd(t.nano)]);
        counts.imported++;
      }
    });
  } finally {
    db.close();
  }
  return counts;
}
