// Home's calls on the kernel's Board API (core/src/board/routes.ts): the one read and the writes a Needs-you row does.
// Ids in paths are task or write ids (uuids), never identifiers.
import { api, type C, type Of } from "./kernel";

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

export const homeApi = {
  read: () => api("GET /api/home"),
  /** One page of the full Needs you list (the newest ten are on `read`): `offset` rows in, at most `limit` (100). */
  needs: (offset: number, limit: number) => api("GET /api/home/needs", { input: { offset, limit } }),
  /** `until: null` is Undo: the row is back at once. */
  snooze: (ref: string, until: string | null) => api("POST /api/home/snooze", { input: { ref, until } }),
  seen: (position: string) => api("POST /api/home/seen", { input: { position } }),
  /** Skip (or take back the skip of) the teammate or reach step; the model step can't be skipped. */
  skipStep: (step: "teammate" | "reach", skipped: boolean) => api("POST /api/get-started/skip", { input: { step, skipped } }),
  /** Hide (or bring back) all Tips, or dismiss one by its id. */
  tips: (body: { hidden: boolean } | { dismiss: string }) => api("POST /api/get-started/tips", { input: body }),
  /** Finish setup: what is left is skipped. */
  finishGetStarted: () => api("POST /api/get-started"),
  decide: (decision: string, digest: string, as: "approve" | "reject", reason?: string) =>
    api("POST /api/decisions/:id/decide", { params: { id: decision }, input: { digest, decision: as, ...(reason ? { reason } : {}) } }),
  /** A module's question: the button's place among its options. */
  answer: (question: string, option: number) => api("POST /api/questions/:id/answer", { params: { id: question }, input: { option } }),
  /** Delivery rows: whether the write that was sent arrived. */
  resolve: (write: string, outcome: "delivered" | "failed") => api("POST /api/writes/:id/resolve", { params: { id: write }, input: { outcome } }),
};
export type Fenced = Of<typeof C.Fenced>;
export type OwnerQuestion = Of<typeof C.OwnerQuestion>;
