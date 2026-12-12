// Tasks' calls on the kernel's Board API (core/src/board/routes.ts): the board, one task, and every write a row, a card,
// the drawer or the task page makes. Task routes take the task's uuid; an identifier (WOR-12, from a link) is resolved first.
import { HttpStatusError, kernel, path, type C, type In, type Of } from "./kernel";

export type Board = Of<typeof C.Board>;
export type Card = Of<typeof C.Card>;
export type WorkCard = Of<typeof C.WorkCard>;
/** A card the board holds in a lane (an agent's task): only those carry a `lane`. */
export const isWork = (c: Card): c is WorkCard => "lane" in c;
export type Bucket = Of<typeof C.Bucket>;
export type Lane = Of<typeof C.Lane>;
export type Assignee = Of<typeof C.Assignee>;
export type IssueView = Of<typeof C.IssueView>;
export type CommentView = Of<typeof C.CommentView>;
export type SearchResult = Of<typeof C.SearchResult>;
export type SearchFilter = NonNullable<Of<typeof C.SearchFilter>>;
export type Planned = Of<typeof C.Planned>;
export type TaskPlan = In<typeof C.TaskPlan>;
export type TaskCreate = In<typeof C.TaskCreate>;
export type TaskEdit = In<typeof C.TaskEdit>;
export type Lineage = Of<typeof C.Lineage>;

/** An answer to a question that has since been replaced (409 `stale`): the page reads the new one. */
export class StaleAnswer extends Error {
  constructor() {
    super("This question changed: read the new one");
  }
}

/** The owner's answer to the question a task waits on: `wait` names that question, so the kernel refuses a reply to a replaced one. */
export async function answerTask(task: string, body: string, wait: string): Promise<Of<typeof C.Posted>> {
  try {
    return await tasksApi.comment(task, body, { wait });
  } catch (e) {
    throw e instanceof HttpStatusError && e.status === 409 && e.code === "stale" ? new StaleAnswer() : e;
  }
}

export const BUCKETS: readonly Bucket[] = ["triage", "today", "tomorrow", "later", "backlog"];
export const BUCKET_NAMES: Record<Bucket, string> = { triage: "New", today: "Today", tomorrow: "Tomorrow", later: "This week", backlog: "Backlog" };

/** The number in a task reference (12 in WOR-12), or undefined. */
export const numberOf = (ref: string) => /^[A-Za-z][A-Za-z0-9]*-(\d+)$/.exec(ref)?.[1];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const tasksApi = {
  board: () => kernel.get<Board>("/api/board"),
  task: (id: string) => kernel.get<IssueView>(path`/api/tasks/${id}`),
  /** A task by its uuid or its identifier. The number is the task's own (an imported task keeps it under the board's prefix), so an
   * old link's `PEN-12` reads as this board's `T-12`; the search index may trail a new task, so the caller tries the board first. */
  async find(ref: string, prefix = ""): Promise<IssueView> {
    if (UUID.test(ref)) return tasksApi.task(ref);
    const n = numberOf(ref);
    const want = (n && prefix ? `${prefix}-${n}` : ref).toLowerCase();
    const hit = (await tasksApi.search(want, 10)).rows.find((r) => r.identifier.toLowerCase() === want);
    if (!hit) throw new Error(`no task ${ref}`);
    return tasksApi.task(hit.id);
  },
  /** One create per click: the 20 s deadline says it timed out instead of leaving the button spinning. */
  create: (t: TaskCreate) => kernel.post<Of<typeof C.TaskCreated>>("/api/tasks", t, 20_000),
  /** `request`: made once per send and resent on a retry, so a chat message is posted once. `wait`: the question a reply answers. */
  comment: (id: string, body: string, extra: { request?: string; wait?: string } = {}) => kernel.post<Of<typeof C.Posted>>(path`/api/tasks/${id}/comments`, { body, ...extra } satisfies In<typeof C.TaskComment>),
  /** Reassigning stops the previous holder's run; the note is the new holder's first input. Answers who held it and where it sat: Undo is one more assign (and a plan). */
  assign: (id: string, to: string, note?: string) => kernel.post<Of<typeof C.Assigned>>(path`/api/tasks/${id}/assign`, { to, ...(note ? { note } : {}) }),
  close: (id: string, as: "done" | "cancelled") => kernel.post(path`/api/tasks/${id}/close`, { as }),
  reopen: (id: string) => kernel.post(path`/api/tasks/${id}/reopen`),
  /** Answers what it replaced: Undo is one more plan with `undo`. */
  plan: (id: string, p: TaskPlan) => kernel.post<Planned>(path`/api/tasks/${id}/plan`, p),
  /** The owner's tasks in the order they rank, first on top. `move` first plans one of them (a drop from another column), in the same write; answers what it replaced. */
  order: (ids: string[], move?: { task: string; bucket: Bucket; planOn?: string | null; since?: string | null }) => kernel.post<Of<typeof C.Ordered>>(path`/api/board/order`, { ids, ...(move ? { move } : {}) } satisfies In<typeof C.TaskOrder>),
  merge: (id: string, into: string) => kernel.post(path`/api/tasks/${id}/merge`, { into }),
  read: (id: string) => kernel.post(path`/api/tasks/${id}/read`),
  retry: (id: string) => kernel.post(path`/api/tasks/${id}/retry`),
  /** Stops the task's running work (`run`: the run the page shows working, so one started since is never stopped); the task stays open and can be started again by a comment or Retry. */
  stop: (id: string, run: string) => kernel.post<Of<typeof C.Stopped>>(path`/api/tasks/${id}/stop`, { run } satisfies In<typeof C.StopRun>),
  /** Each field present is changed: title, description, project (by name; null clears) and the model and effort this task runs on (null clears). */
  edit: (id: string, e: TaskEdit) => kernel.post(path`/api/tasks/${id}/edit`, e),
  attach: (id: string, file: { name: string; mime: string; data: string }) => kernel.post<{ id: string }>(path`/api/tasks/${id}/attachments`, file),
  fileHref: (id: string, file: string) => path`/api/tasks/${id}/attachments/${file}`,
  /** `agent`: for a task you hold, the teammate that runs each copy (an agent's own task repeats with its holder). */
  recurring: (id: string, cron: string, tz: string, agent?: string) => kernel.post<Of<typeof C.RecurringSet>>(path`/api/tasks/${id}/recurring`, { cron, tz, ...(agent ? { agent } : {}) }),
  /** Ends the schedule a task made for itself. */
  stopRecurring: (id: string) => kernel.post<Of<typeof C.RecurringStopped>>(path`/api/tasks/${id}/recurring/stop`),
  search: (q: string, limit = 30, offset = 0, filter?: SearchFilter) => kernel.get<SearchResult>("/api/search", { q, limit, offset, filter: filter && JSON.stringify(filter) }),
};

/** The task prefix the identifiers carry (WOR in WOR-12), for linking task references in text. */
export const prefixOf = (b: Pick<Board, "buckets" | "work" | "done"> | null | undefined): string => {
  const any = b ? [...BUCKETS.flatMap((k) => b.buckets[k]), ...b.work, ...b.done][0] : undefined;
  return any?.identifier.replace(/-\d+$/, "") ?? "";
};
