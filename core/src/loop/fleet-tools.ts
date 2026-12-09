import { z } from "zod";
import { holds } from "../policy/index.ts";
import type { Tx } from "../store/index.ts";
import { coachDue, linkedAsks, linkedSaid, readLinked, unstampRecheck, ownerCards, ownerRecheck, recheckRows, RecheckSlice, recordReview, REF_ID, reviewHistory, type AttemptCtx } from "../work/index.ts";
import { LOCAL_TOOL_ROWS } from "../tool-rows/index.ts";
import { coreTool, error, ok, refOf, stale, type CoreTool } from "./core-kit.ts";

/** The call still holds its task and its agent is still the enabled settler, checked in the transaction that reads or acts
 * (a module update may take the settler role away after the call was let in). */
async function settlerNow(tx: Tx, a: AttemptCtx): Promise<void> {
  if (!(await holds(tx, refOf(a)))) throw stale();
  const r = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [a.ws, a.agent]);
  if (!r.rowCount) throw stale();
}

// The fleet settler's own tools beyond `fleet_status`, ported from the legacy Fleet Steward with its descriptions and limits:
// the cards that reached the owner, the review due list and record, and the owner-task recheck. Granted to nobody: only the
// settler (the agent of the module providing fleet_ops) is offered them, as legacy gave them to the Steward's roles alone.

export const FLEET_TOOLS: Record<string, CoreTool> = {
  fleet_owner_cards: coreTool({
    ...LOCAL_TOOL_ROWS.fleet_owner_cards,
    run: async ({ a, ws, read }, p) => ok(JSON.stringify(await read(async (tx) => (await settlerNow(tx, a), ownerCards(tx, ws, p.after, p.limit ?? 20))))),
  }),
  coach_due: coreTool({
    ...LOCAL_TOOL_ROWS.coach_due,
    run: async ({ e, a, ws, read }, p) =>
      ok(JSON.stringify(await read(async (tx) => (await settlerNow(tx, a), p.history ? reviewHistory(tx, ws, a.agent, e.now(), p.before ? new Date(p.before) : undefined) : coachDue(tx, ws, a.agent, e.now()))))),
  }),
  coach_record: coreTool({
    ...LOCAL_TOOL_ROWS.coach_record,
    run: async ({ a, name }, p) => {
      const r = z
        .union([z.object({ recorded: z.literal(true), agent_key: z.string(), outcome: z.string() }), z.object({ refused: z.string() })])
        .parse(
          await a.act(name, async (w) => {
            await settlerNow(w.tx, a);
            return recordReview(w.tx, a.ws, { agent: a.agent, attempt: a.attempt }, { agent_key: p.agent_key, outcome: p.outcome, findings: p.findings, filed: p.filed ?? [], window_from: p.window_from, window_to: p.window_to, note: p.note });
          }),
        );
      return "refused" in r ? error("not_recorded", r.refused) : ok(JSON.stringify(r));
    },
  }),
  owner_tasks_recheck: coreTool({
    ...LOCAL_TOOL_ROWS.owner_tasks_recheck,
    // The stamps and the slice commit with the step's answer in one transaction, so a replay returns the same slice; the linked
    // items are read after it (live, off the transaction) under one deadline: a source that cannot answer leaves them unstated.
    run: async ({ e, a, name }) => {
      const slice = RecheckSlice.parse(
        await a.act(name, async (w) => {
          await settlerNow(w.tx, a);
          return ownerRecheck(w.tx, a.ws, e.now());
        }),
      );
      // The read is a journaled step of its own: a replay returns what the source said and never asks it again.
      const asks = linkedAsks(slice);
      const read = e.linkedState && asks.length ? await a.step(`${name}:linked`, () => readLinked(e.linkedState!, asks)) : undefined;
      const said = linkedSaid(read);
      // A task the source did not get to (its deadline, or the source did not answer) was not checked: it stays due for the next run.
      // Only this slice's own stamp is undone, so a later check of the task stands.
      const unchecked = said.unavailable ? asks.map((t) => t.task) : [...said.skipped.keys()];
      if (unchecked.length) await a.act(`${name}:retry`, (w) => unstampRecheck(w.tx, a.ws, unchecked, slice.stamped_at));
      return ok(JSON.stringify(recheckRows(slice, said)));
    },
  }),
};
