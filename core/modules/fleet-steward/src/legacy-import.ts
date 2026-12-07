// The Fleet Steward's cutover import: the legacy service's `state.json` (its detector, alert, recheck and snooze records).
// The new Steward keeps no store of its own: it reads the core's live state (`core.fleet_status`), its memory (imported by
// the core with every agent's) and its marker tasks, so each record here is reported as dropped with why, never carried.
import { legacyImport } from "@aidenhq/core-sdk";

export const STATE_FILE = "data/modules/fleet-steward/steward/state.json";

// Why each legacy key needs no carrying; a key not named here is reported as unknown, still dropped.
const WHY: Record<string, string> = {
  detector: "open incidents: the first Fleet Ops check reads them again live from fleet_status",
  last_filed: "the detector's filing pace: the check is an hourly routine now",
  owner_told: "which flags told the owner the Steward was unreachable: that notice is retired with dispatch",
  routine_paused_at: "when the Steward paused a routine: the pause itself carries (the core imports fleet_pauses); a legacy pause has no hold task, so the owner or the Steward's next check resumes it",
  lifecycle_since: "computer lifecycle timers: the launcher's state is read live",
  dispatch_healthy_since: "dispatch's health: dispatch is retired",
  dispatch_incident: "dispatch's open incident: dispatch is retired",
  followup_snoozes: "the owner's snoozes of brief lines: the Board's snoozes carry them (board import)",
  owner_rechecked: "when each owner task was last rechecked: the recheck pages the backlog by task number",
  alerts: "Alertmanager's firing alerts: the monitoring module announces each still-firing alert again",
};

export default legacyImport("fleet-steward", async (r) => {
  const text = r.file(STATE_FILE);
  if (text === undefined) return { counts: {} };
  const parsed: unknown = JSON.parse(text);
  const keys = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? Object.keys(parsed).sort() : [];
  return { counts: {}, dropped: keys.map((k) => ({ table: k, why: WHY[k] ?? "a record the new Steward does not read" })) };
});
