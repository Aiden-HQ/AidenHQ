// Aria's cutover import (phase 8 Task 7): the legacy service's state.json holds the proposal she saved for the Aria page,
// which the new module keeps in its one-row `suggestion` table.
import { legacyImport, z } from "@aidenhq/core-sdk";

export const ARIA_STATE = "data/modules/aria/aria/state.json";
const State = z.object({ suggestion: z.object({ at: z.string() }).catchall(z.unknown()).optional() });

export default legacyImport("aria", async (run) => {
  const text = run.file(ARIA_STATE);
  const suggestion = text ? State.parse(JSON.parse(text)).suggestion : undefined;
  if (!suggestion) return { counts: {} };
  const { at, ...body } = suggestion;
  const { rowCount } = await run.db.query("insert into suggestion (id, body, at) values (true, $1::jsonb, $2) on conflict (id) do nothing", [JSON.stringify(body), at]);
  return { counts: { suggestion: rowCount } };
});
