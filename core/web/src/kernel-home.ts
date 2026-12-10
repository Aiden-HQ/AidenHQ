// Home's calls on the kernel's Board API (core/src/board/routes.ts): the one read and the writes a Needs-you row does.
// Ids in paths are task or write ids (uuids), never identifiers.
import { kernel, path, type C, type Of } from "./kernel";
import { answerTask } from "./kernel-tasks";

export type Home = Of<typeof C.Home>;
/** What a device keeps of Home to paint at once after a reload: counts, the team and today's events, never a row, a title or a notice's text. The live read replaces it. */
export type HomePainted = Pick<Home, "asOf" | "greeting" | "team" | "today" | "todayRead"> & { painted: true };
export type NeedRow = Of<typeof C.NeedRow>;
export type Needs = Of<typeof C.Needs>;
export type Question = Of<typeof C.Question>;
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
  /** One page of the full Needs you list (the newest ten are on `read`): `offset` rows in, at most `limit` (100). */
  needs: (offset: number, limit: number) => kernel.get<Needs>("/api/home/needs", { offset, limit }),
  /** `until: null` is Undo: the row is back at once. */
  snooze: (ref: string, until: string | null) => kernel.post("/api/home/snooze", { ref, until }),
  seen: (position: string) => kernel.post("/api/home/seen", { position }),
  /** Skip (or take back the skip of) the teammate or reach step; the model step can't be skipped. */
  skipStep: (step: "teammate" | "reach", skipped: boolean) => kernel.post("/api/get-started/skip", { step, skipped }),
  /** Hide (or bring back) all Tips, or dismiss one by its id. */
  tips: (body: { hidden: boolean } | { dismiss: string }) => kernel.post("/api/get-started/tips", body),
  /** Finish setup: what is left is skipped. */
  finishGetStarted: () => kernel.post("/api/get-started"),
  decide: (decision: string, digest: string, as: "approve" | "reject", reason?: string) =>
    kernel.post(path`/api/decisions/${decision}/decide`, { digest, decision: as, ...(reason ? { reason } : {}) }),
  /** The whole request (`full`), never the preview: Approve is offered only once what the digest covers shows. */
  explain: (write: string) => kernel.get<Explanation>(path`/api/writes/${write}`, { full: "true" }),
  /** Delivery rows: whether the write that was sent arrived. */
  resolve: (write: string, outcome: "delivered" | "failed") => kernel.post(path`/api/writes/${write}/resolve`, { outcome }),
  /** The answer to a Needs row: `wait` is the row's own. */
  answer: answerTask,
  close: (task: string, as: "done" | "cancelled") => kernel.post(path`/api/tasks/${task}/close`, { as }),
  retry: (task: string) => kernel.post(path`/api/tasks/${task}/retry`),
  /** A Since row's Reopen: an agent closed the owner's task and it is still closed. */
  reopen: (task: string) => kernel.post(path`/api/tasks/${task}/reopen`),
  task: (task: string) => kernel.get<IssueView>(path`/api/tasks/${task}`),
};
export type Fenced = Of<typeof C.Fenced>;
