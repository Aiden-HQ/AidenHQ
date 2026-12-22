// Tasks › Scheduled, Agents › Decisions and the run trace, on the kernel's Board API.
import { api, type C, type Of } from "./kernel";
import { uuid } from "./kernel-chat";
import { tasksApi } from "./kernel-tasks";

export type ScheduledRow = Of<typeof C.Board>["schedules"][number];
export type DecisionRow = Of<typeof C.DecisionRow>;
export type Explanation = Of<typeof C.Explanation>;
export type WriteCard = Of<typeof C.WriteCard>;
export type RunTrace = Of<typeof C.RunTrace>;

// The request id of a Run now that has no answer yet, per schedule and for every view that offers it: pressing again (here or on
// the task page, after leaving and coming back) is the same request, so the kernel starts one task.
const runRequests = new Map<string, string>();

export const opsApi = {
  schedules: () => tasksApi.board().then((b) => ({ rows: b.schedules, timezone: b.timezone })),
  /** One request id per schedule until a run is confirmed started, so a retried Run now starts one task. */
  runNow: async (id: string) => {
    const request = runRequests.get(id) ?? uuid();
    runRequests.set(id, request);
    const started = await api("POST /api/schedules/:id/run", { params: { id }, input: { request } });
    if (runRequests.get(id) === request) runRequests.delete(id);
    return started;
  },
  /** `pending`: only the writes whose decision waits on the owner. */
  decisions: (limit: number, pending?: boolean) => api("GET /api/writes", { input: pending ? { limit, pending: "true" } : { limit } }),
  explain: (id: string, full?: boolean) => api("GET /api/writes/:id", { params: { id }, input: full ? { full: "true" } : undefined }),
  trace: (id: string) => api("GET /api/attempts/:id", { params: { id } }),
};
