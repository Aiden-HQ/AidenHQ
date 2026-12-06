// Tasks › Scheduled, Agents › Decisions and the run trace, on the kernel's Board API.
import { kernel, path, type C, type Of } from "./kernel";

export type ScheduledRow = Of<typeof C.Board>["schedules"][number];
export type DecisionRow = Of<typeof C.DecisionRow>;
export type Explanation = Of<typeof C.Explanation>;
export type RunTrace = Of<typeof C.RunTrace>;
type Saved = Of<typeof C.SettingsSaved>;

export const opsApi = {
  schedules: () => kernel.get<Of<typeof C.Board>>("/api/board").then((b) => ({ rows: b.schedules, timezone: b.timezone })),
  /** `request` is made once per click and resent on a retry, so a retried Run now starts one task. */
  runNow: (id: string, request: string) => kernel.post<Of<typeof C.RunStarted>>(path`/api/schedules/${id}/run`, { request }),
  /** A schedule tied to a task changes its time through the task. */
  setRecurring: (task: string, cron: string, tz: string) => kernel.post<Of<typeof C.RecurringSet>>(path`/api/tasks/${task}/recurring`, { cron, tz }),
  saveSchedule: (schedule: string, field: "paused" | "cron" | "tz", value: unknown, base: number) =>
    kernel.post<Saved>("/api/settings", { changes: [{ subject: { kind: "schedule", schedule, field }, value, base }] }),
  decisions: () => kernel.get<Of<typeof C.DecisionsList>>("/api/writes"),
  explain: (id: string, full?: boolean) => kernel.get<Explanation>(path`/api/writes/${id}`, full ? { full: "true" } : undefined),
  trace: (id: string) => kernel.get<RunTrace>(path`/api/attempts/${id}`),
};
