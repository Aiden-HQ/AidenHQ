// Home's calls on the kernel's Board API (core/src/board/routes.ts): the one read and the writes a Needs-you row does.
// Ids in paths are task or write ids (uuids), never identifiers.
import { kernel, path, type C, type Of } from "./kernel";

export type Home = Of<typeof C.Home>;
export type NeedRow = Of<typeof C.NeedRow>;
export type Waiting = Of<typeof C.Waiting>;
export type SinceItem = Of<typeof C.SinceItem>;
export type GetStarted = Of<typeof C.GetStarted>;
export type TaskRef = Of<typeof C.TaskRef>;
export type FaceRef = Of<typeof C.FaceRef>;
export type DecisionRow = Of<typeof C.DecisionRow>;
export type Explanation = Of<typeof C.Explanation>;
export type IssueView = Of<typeof C.IssueView>;

export const homeApi = {
  read: () => kernel.get<Home>("/api/home"),
  /** `until: null` is Undo: the row is back at once. */
  snooze: (ref: string, until: string | null) => kernel.post("/api/home/snooze", { ref, until }),
  seen: (position: string) => kernel.post("/api/home/seen", { position }),
  /** Finish setup: what is left is skipped. */
  finishGetStarted: () => kernel.post("/api/get-started"),
  decide: (decision: string, digest: string, as: "approve" | "reject", reason?: string) =>
    kernel.post(path`/api/decisions/${decision}/decide`, { digest, decision: as, ...(reason ? { reason } : {}) }),
  /** The whole request (`full`), never the preview: Approve is offered only once what the digest covers shows. */
  explain: (write: string) => kernel.get<Explanation>(path`/api/writes/${write}`, { full: "true" }),
  /** Delivery rows: whether the write that was sent arrived. */
  resolve: (write: string, outcome: "delivered" | "failed") => kernel.post(path`/api/writes/${write}/resolve`, { outcome }),
  comment: (task: string, body: string) => kernel.post(path`/api/tasks/${task}/comments`, { body }),
  close: (task: string, as: "done" | "cancelled") => kernel.post(path`/api/tasks/${task}/close`, { as }),
  retry: (task: string) => kernel.post(path`/api/tasks/${task}/retry`),
  task: (task: string) => kernel.get<IssueView>(path`/api/tasks/${task}`),
};
export type Fenced = Of<typeof C.Fenced>;
