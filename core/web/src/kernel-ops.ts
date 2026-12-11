// Tasks › Scheduled, Agents › Decisions and the run trace, on the kernel's Board API.
import { kernel, path, type C, type Of } from "./kernel";
import { tasksApi } from "./kernel-tasks";

export type ScheduledRow = Of<typeof C.Board>["schedules"][number];
export type DecisionRow = Of<typeof C.DecisionRow>;
export type Explanation = Of<typeof C.Explanation>;
export type RunTrace = Of<typeof C.RunTrace>;

export const opsApi = {
  schedules: () => tasksApi.board().then((b) => ({ rows: b.schedules, timezone: b.timezone })),
  /** `request` is made once per click and resent on a retry, so a retried Run now starts one task. */
  runNow: (id: string, request: string) => kernel.post<Of<typeof C.RunStarted>>(path`/api/schedules/${id}/run`, { request }),
  /** `pending`: only the writes whose decision waits on the owner. */
  decisions: (limit: number, pending?: boolean) => kernel.get<Of<typeof C.DecisionsList>>("/api/writes", pending ? { limit, pending: "true" } : { limit }),
  explain: (id: string, full?: boolean) => kernel.get<Explanation>(path`/api/writes/${id}`, full ? { full: "true" } : undefined),
  trace: (id: string) => kernel.get<RunTrace>(path`/api/attempts/${id}`),
};
