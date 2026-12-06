// Tasks' calls on the kernel's Board API (core/src/board/routes.ts): the board, one task, and every write a row, a card,
// the drawer or the task page makes. Task routes take the task's uuid; an identifier (WOR-12, from a link) is resolved first.
import { kernel, path, type C, type In, type Of } from "./kernel";

export type Board = Of<typeof C.Board>;
export type Card = Of<typeof C.Card>;
export type WorkCard = Of<typeof C.WorkCard>;
export type Bucket = Of<typeof C.Bucket>;
export type Lane = Of<typeof C.Lane>;
export type Assignee = Of<typeof C.Assignee>;
export type IssueView = Of<typeof C.IssueView>;
export type CommentView = Of<typeof C.CommentView>;
export type SearchResult = Of<typeof C.SearchResult>;
export type Planned = Of<typeof C.Planned>;
export type TaskPlan = In<typeof C.TaskPlan>;
export type TaskCreate = In<typeof C.TaskCreate>;

export const BUCKETS: readonly Bucket[] = ["triage", "today", "tomorrow", "later", "backlog"];
export const BUCKET_NAMES: Record<Bucket, string> = { triage: "New", today: "Today", tomorrow: "Tomorrow", later: "This week", backlog: "Backlog" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const tasksApi = {
  board: () => kernel.get<Board>("/api/board"),
  task: (id: string) => kernel.get<IssueView>(path`/api/tasks/${id}`),
  /** A task by its uuid or its identifier: an identifier is looked up in the search index, matched exactly. */
  async find(ref: string): Promise<IssueView> {
    if (UUID.test(ref)) return tasksApi.task(ref);
    const hit = (await tasksApi.search(ref, 10)).rows.find((r) => r.identifier.toLowerCase() === ref.toLowerCase());
    if (!hit) throw new Error(`no task ${ref}`);
    return tasksApi.task(hit.id);
  },
  /** One create per click: the 20 s deadline says it timed out instead of leaving the button spinning. */
  create: (t: TaskCreate) => kernel.post<Of<typeof C.TaskCreated>>("/api/tasks", t, 20_000),
  comment: (id: string, body: string) => kernel.post<Of<typeof C.Posted>>(path`/api/tasks/${id}/comments`, { body }),
  /** Reassigning stops the previous holder's run; the note is the new holder's first input. */
  assign: (id: string, to: string, note?: string) => kernel.post(path`/api/tasks/${id}/assign`, { to, ...(note ? { note } : {}) }),
  close: (id: string, as: "done" | "cancelled") => kernel.post(path`/api/tasks/${id}/close`, { as }),
  reopen: (id: string) => kernel.post(path`/api/tasks/${id}/reopen`),
  /** Answers what it replaced: Undo is one more plan with `undo`. */
  plan: (id: string, p: TaskPlan) => kernel.post<Planned>(path`/api/tasks/${id}/plan`, p),
  merge: (id: string, into: string) => kernel.post(path`/api/tasks/${id}/merge`, { into }),
  read: (id: string) => kernel.post(path`/api/tasks/${id}/read`),
  retry: (id: string) => kernel.post(path`/api/tasks/${id}/retry`),
  attach: (id: string, file: { name: string; mime: string; data: string }) => kernel.post<{ id: string }>(path`/api/tasks/${id}/attachments`, file),
  fileHref: (id: string, file: string) => path`/api/tasks/${id}/attachments/${file}`,
  recurring: (id: string, cron: string, tz: string) => kernel.post<Of<typeof C.RecurringSet>>(path`/api/tasks/${id}/recurring`, { cron, tz }),
  search: (q: string, limit = 30) => kernel.get<SearchResult>("/api/search", { q, limit }),
};

/** The `Planned.undo` a plan answered, as a plan to send back. */
export const undoOf = (p: Planned): TaskPlan => p.undo;

/** The task prefix the identifiers carry (WOR in WOR-12), for linking task references in text. */
export const prefixOf = (b: Pick<Board, "buckets" | "work" | "done"> | null | undefined): string => {
  const any = b ? [...BUCKETS.flatMap((k) => b.buckets[k]), ...b.work, ...b.done][0] : undefined;
  return any?.identifier.replace(/-\d+$/, "") ?? "";
};
