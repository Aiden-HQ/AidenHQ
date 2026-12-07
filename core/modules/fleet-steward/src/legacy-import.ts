// The Fleet Steward's cutover import: the legacy service's `state.json` (its detector, alert, recheck and snooze records).
// The new Steward keeps no store of its own: it reads the core's live state (`core.fleet_status`), its memory (imported by
// the core with every agent's) and its marker tasks, so each record here is reported as dropped with why, never carried.
import { legacyImport } from "@aidenhq/core-sdk";

export const STATE_FILE = "data/modules/fleet-steward/steward/state.json";

// Why each legacy key needs no carrying; a key not named here is reported as unknown, still dropped.
const WHY: Record<string, string> = {
  detector: "open incidents: stuck tasks and failing agents or routines show again in fleet_status; the legacy checks of pull requests and connection health are retired, so those incidents are not carried",
  last_filed: "the detector's filing pace: the check is an hourly routine now",
  owner_told: "which flags told the owner the Steward was unreachable: that notice is retired with dispatch",
  routine_paused_at: "when the Steward paused a routine: a routine still paused stays paused, and the Steward's fleet check takes on each pause from before the move (paused_rev 0, no hold task) with a hold of its own",
  lifecycle_since: "computer lifecycle timers: the launcher's state is read live",
  dispatch_healthy_since: "dispatch's health: dispatch is retired",
  dispatch_incident: "dispatch's open incident: dispatch is retired",
  followup_snoozes: "the owner's snoozes of daily-brief lines: the core's Board import carries each unexpired one as a Home snooze of that task",
  owner_rechecked: "when each owner task was last rechecked: the recheck pages the backlog by task number",
  alerts: "Alertmanager's firing alerts: the monitoring module announces each still-firing alert again",
};

export default legacyImport("fleet-steward", async (r) => {
  const text = r.file(STATE_FILE);
  if (text === undefined) return { counts: {} };
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${STATE_FILE} is not a JSON object`);
  const keys = Object.keys(parsed).sort();
  return { counts: {}, dropped: keys.map((k) => ({ table: k, why: (Object.hasOwn(WHY, k) ? WHY[k] : undefined) ?? "a record the new Steward does not read" })) };
});
