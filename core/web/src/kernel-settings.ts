// Settings reads and saves on the kernel's revision API, shared by the pages that edit a setting where it lives: an agent's
// fields, a module's settings tab, Agents › Modules' switch. The settings lane's cards use the same routes.
import { kernel, path, type C, type In, type Of } from "./kernel";

export type SettingRow = Of<typeof C.SettingRow>;
export type SettingSubject = SettingRow["subject"];
export type SettingsRead = Of<typeof C.SettingsRead>;
export type RevisionRow = Of<typeof C.RevisionRow>;
export type Saved = Of<typeof C.SettingsSaved>;
export type Change = { subject: SettingSubject; value: unknown; base: number };

export const settingsApi = {
  /** The rows one scope (a module, or `core`) declares, with their revisions. */
  read: (scope: string, page?: string) => kernel.get<SettingsRead>("/api/settings", { scope, ...(page ? { page } : {}) }),
  /** One revision for every touched subject, each on the `base` the page showed; `page` limits a module page's proposal to its own keys. */
  save: (changes: Change[], page?: string) => kernel.post<Saved>("/api/settings", { changes, ...(page ? { page } : {}) }),
  undo: (revision: string) => kernel.post<Saved>("/api/settings/undo", { revision }),
  revisions: (subject?: string, limit = 30) => kernel.get<Of<typeof C.Revisions>>("/api/settings/revisions", { subject, limit }),
  /** The update the reviewer refused (Settings › Updates' Retry), or null when nothing was refused. */
  refusedUpdate: () => kernel.get<Of<typeof C.RefusedUpdate>>("/api/settings/updates/refused"),
  /** What runs, what the updater found and its last error (null without an updater). */
  updateStatus: () => kernel.get<Of<typeof C.UpdateStatus>>("/api/settings/updates/status"),
  /** Update now: the loop checks at once and starts the newest approved release, whatever the hour. */
  updateNow: () => kernel.post<Of<typeof C.UpdateRetried>>("/api/settings/updates/now"),
  /** Every skill the loaded modules offer, for the every-agent list. */
  skills: () => kernel.get<Of<typeof C.SkillList>>("/api/skills"),
  /** Retry that refused update (named by its manifest, the one shown): the loop re-runs it through the review as the owner's own request. */
  retryUpdate: (manifestSha256: string) => kernel.post<Of<typeof C.UpdateRetried>>("/api/settings/updates/retry", { manifestSha256 } satisfies In<typeof C.UpdateRetry>),
  /** A module's on/off is its `module` setting: the route keeps the pinned source with it. */
  toggleModule: (name: string, on: boolean, base?: number) => kernel.post<Saved>(path`/api/modules/${name}`, { on, ...(base === undefined ? {} : { base }) } satisfies In<typeof C.ModuleToggle>),
};
