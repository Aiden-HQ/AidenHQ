// Settings reads and saves on the kernel's revision API, shared by the pages that edit a setting where it lives: an agent's
// fields, a module's settings tab, Agents › Modules' switch. The settings lane's cards use the same routes.
import { api, type C, type Of } from "./kernel";

export type SettingRow = Of<typeof C.SettingRow>;
export type SettingSubject = SettingRow["subject"];
export type RevisionRow = Of<typeof C.RevisionRow>;
export type Saved = Of<typeof C.SettingsSaved>;
export type Change = { subject: SettingSubject; value: unknown; base: number };

/** The change that pauses, resumes or re-times one schedule, on the revision the page showed. */
export const scheduleChange = (schedule: string, field: "paused" | "cron" | "tz", value: unknown, base: number): Change => ({ subject: { kind: "schedule", schedule, field }, value, base });

export const settingsApi = {
  /** The rows one scope (a module, or `core`) declares, with their revisions. */
  read: (scope: string, page?: string) => api("GET /api/settings", { input: { scope, ...(page ? { page } : {}) } }),
  /** One revision for every touched subject, each on the `base` the page showed; `page` limits a module page's proposal to its own keys. */
  save: (changes: Change[], page?: string) => api("POST /api/settings", { input: { changes, ...(page ? { page } : {}) } }),
  undo: (revision: string) => api("POST /api/settings/undo", { input: { revision } }),
  revisions: (subject?: string, limit = 30) => api("GET /api/settings/revisions", { input: { subject, limit } }),
  /** The update the reviewer refused (Settings › Updates' Retry), or null when nothing was refused. */
  refusedUpdate: () => api("GET /api/settings/updates/refused"),
  /** What runs, what the updater found and its last error (null without an updater). */
  updateStatus: () => api("GET /api/settings/updates/status"),
  /** Whether product telemetry is sending, why not, its last send and the next batch exactly as it would go (Settings › Privacy). */
  telemetry: () => api("GET /api/settings/telemetry"),
  /** Report a problem: the bundle the kernel built from the owner's note and holds for Send. */
  reportPreview: (note: string) => api("POST /api/settings/telemetry/report/preview", { input: { note } }),
  /** Sends the held bundle exactly as it was reviewed. */
  reportSend: (id: string) => api("POST /api/settings/telemetry/report", { input: { id } }),
  /** Update now: the loop checks at once and starts the newest approved release, whatever the hour. */
  updateNow: () => api("POST /api/settings/updates/now"),
  /** Every skill the loaded modules offer, for the every-agent list. */
  skills: () => api("GET /api/skills"),
  /** Retry that refused update (named by its manifest, the one shown): the loop re-runs it through the review as the owner's own request. */
  retryUpdate: (manifestSha256: string) => api("POST /api/settings/updates/retry", { input: { manifestSha256 } }),
};
