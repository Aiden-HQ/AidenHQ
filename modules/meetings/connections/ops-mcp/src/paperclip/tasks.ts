import type { Db } from "../db/db.js";
import { nowIso, sha256 } from "../util/ids.js";
import type { Logger } from "../util/log.js";
import type { IssueComment, IssueRef, PaperclipApi } from "./api.js";

export type TaskKind = "action" | "meeting_review" | "conflict";

export interface ExternalTaskRow {
  marker: string;
  kind: TaskKind;
  issue_id: string | null;
  issue_ref: string | null;
  status: "open" | "resolved" | "closed" | "pending_create";
  payload_json: string;
  created_at: string;
  updated_at: string;
}

export interface TaskOutcome {
  marker: string;
  issue_id?: string;
  issue_ref?: string;
  state: "created" | "existing" | "pending_create";
}

export interface TaskDraft {
  title: string;
  provenance: { label: string; value: string }[];
  reason: string;
  suggested_action?: string;
  extra_sections?: { heading: string; body: string }[];
  labels: string[];
  assignee_agent_id?: string;
}

export function renderTaskBody(d: TaskDraft, marker: string): string {
  const lines = ["## Source", "", ...d.provenance.map((p) => `${p.label}: ${p.value}`), "", "## Reason", "", d.reason];
  if (d.suggested_action) lines.push("", "## Suggested action", "", d.suggested_action);
  for (const s of d.extra_sections ?? []) lines.push("", `## ${s.heading}`, "", s.body);
  lines.push("", `<!-- source:${marker} -->`);
  return lines.join("\n");
}

/** Idempotent Paperclip task creation keyed by a marker: each task is recorded in SQLite before and after creation, so reprocessing never duplicates and failed creations are retried later. */
  /** Prefix of the per-comment "already applied or answered" records, one row per comment id. */
const APPLIED_PREFIX = "external_task_applied:";
/** The time a review task was last reopened for a later revision. */
const REOPENED_PREFIX = "external_task_reopened:";

export class TaskService {
  constructor(
    private readonly db: Db,
    private readonly api: PaperclipApi | undefined,
    private readonly log: Logger,
  ) {}

  get(marker: string): ExternalTaskRow | undefined {
    return this.db.prepare("SELECT * FROM external_tasks WHERE marker = ?").get(marker) as ExternalTaskRow | undefined;
  }

  listOpen(kinds: TaskKind[]): ExternalTaskRow[] {
    const ph = kinds.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM external_tasks WHERE status = 'open' AND kind IN (${ph}) ORDER BY created_at`)
      .all(...kinds) as unknown as ExternalTaskRow[];
  }

  async upsert(marker: string, kind: TaskKind, draft: TaskDraft, context: Record<string, unknown> = {}): Promise<TaskOutcome> {
    const existing = this.get(marker);
    if (existing?.issue_id) {
      return { marker, issue_id: existing.issue_id, issue_ref: existing.issue_ref ?? undefined, state: "existing" };
    }
    const payload = JSON.stringify({ draft, context });
    const ts = nowIso();
    if (!existing) {
      this.db
        .prepare(
          "INSERT INTO external_tasks (marker, kind, status, payload_json, created_at, updated_at) VALUES (?, ?, 'pending_create', ?, ?, ?)",
        )
        .run(marker, kind, payload, ts, ts);
    }
    return this.tryCreate(marker, draft);
  }

  /**
   * Reopens a review task the owner already resolved, with the current draft and a note saying why.
   * A task with no issue yet (never created, or creation still pending) is created/retried instead.
   * An issue cancelled by the owner is left closed: they ended it deliberately.
   */
  async reopen(marker: string, draft: TaskDraft, note: string, context: Record<string, unknown> = {}, description?: string): Promise<TaskOutcome> {
    const row = this.get(marker);
    if (!row?.issue_id) return this.upsert(marker, "meeting_review", draft, context);
    let issue: IssueRef | undefined;
    try {
      issue = await this.api?.getIssue(row.issue_id);
    } catch {
      issue = undefined;
    }
    if (issue?.status === "cancelled") return { marker, issue_id: row.issue_id, issue_ref: row.issue_ref ?? undefined, state: "existing" };
    // The body carries the current numbered candidates, so an owner following it picks the event the
    // reply is then interpreted against.
    const payload = JSON.stringify({ draft, context, reopen_note: note, reopen_description: description });
    // The previous round's boundary is cleared first: while this reopen is unpublished, no reply is
    // read (a historical "pick 1" must not authorize the candidates the owner has not seen yet).
    this.db.prepare("DELETE FROM sync_cursors WHERE name = ?").run(`${REOPENED_PREFIX}${marker}`);
    this.db
      .prepare("UPDATE external_tasks SET status = 'open', payload_json = ?, updated_at = ? WHERE marker = ?")
      .run(payload, nowIso(), marker);
    // The earlier "applied" records stay: the reply already answered on this thread is not replayed
    // against the reopened candidates; a newer reply is a new comment id and reads as fresh.
    if (this.api) {
      try {
        if (description) await this.api.updateIssue(row.issue_id, { description });
        await this.api.addComment(row.issue_id, note);
        await this.api.setStatus(row.issue_id, "todo");
        // This is the round boundary, recorded only once Paperclip took the reopen: replies older
        // than it authorized the closed review, not the new candidates, and are ignored.
        this.markReopened(marker);
      } catch (err) {
        // The row is open again with a due reopen: retryPending() posts the note and reopens it later,
        // instead of relying on a wake from a task the owner has already closed.
        this.log.info({ marker, err: String(err).slice(0, 200) }, "review task reopened locally; retried on the next scan");
      }
    } else {
      this.markReopened(marker);
    }
    return { marker, issue_id: row.issue_id, issue_ref: row.issue_ref ?? undefined, state: "existing" };
  }

  /** When this review task's current round opened, so replies older than it are not re-read. */
  reopenedAt(marker: string): string | undefined {
    const raw = this.db.prepare("SELECT cursor FROM sync_cursors WHERE name = ?").get(`${REOPENED_PREFIX}${marker}`) as { cursor: string } | undefined;
    return raw?.cursor;
  }

  async retryPending(): Promise<TaskOutcome[]> {
    const rows = this.db.prepare("SELECT * FROM external_tasks WHERE status = 'pending_create'").all() as unknown as ExternalTaskRow[];
    const out: TaskOutcome[] = [];
    for (const row of rows) {
      const { draft } = JSON.parse(row.payload_json) as { draft: TaskDraft };
      out.push(await this.tryCreate(row.marker, draft));
    }
    // A reopen whose comment or status Paperclip refused is retried here. `reopen_note` is cleared
    // once this round is published, so a later round with its own refused reopen is not skipped by
    // an earlier round's boundary.
    const open = this.db.prepare("SELECT * FROM external_tasks WHERE status = 'open' AND issue_id IS NOT NULL").all() as unknown as ExternalTaskRow[];
    for (const row of open) {
      const { reopen_note, reopen_description } = JSON.parse(row.payload_json) as { reopen_note?: string; reopen_description?: string };
      if (!reopen_note || this.reopenedAt(row.marker)) continue;
      if (!this.api) continue;
      try {
        if (reopen_description) await this.api.updateIssue(row.issue_id!, { description: reopen_description });
        await this.api.addComment(row.issue_id!, reopen_note);
        await this.api.setStatus(row.issue_id!, "todo");
        this.markReopened(row.marker);
        this.clearReopenNote(row.marker);
      } catch (err) {
        // An agent key cannot write across issues outside a run: hand the reopen to the agent with
        // the scan, the way a refused close is, rather than retrying an impossible direct write.
        if (/403|cross-issue|permission|forbidden/i.test(String(err))) {
          this.db.prepare("UPDATE external_tasks SET status = 'resolved', updated_at = ? WHERE marker = ?").run(nowIso(), row.marker);
          this.noteProblem(row.marker, "reopen", reopen_note);
        }
      }
    }
    return out;
  }

  context<T = Record<string, unknown>>(row: ExternalTaskRow): T {
    return (JSON.parse(row.payload_json) as { context: T }).context;
  }

  async userComments(row: ExternalTaskRow): Promise<IssueComment[]> {
    if (!this.api || !row.issue_id) return [];
    const comments = await this.api.listComments(row.issue_id);
    return comments.filter((c) => c.author === "user");
  }

  /** Marks a task resolved locally and tries to close it in Paperclip. A task already closed (or resolved) is a no-op, so a resolution never depends on the review task still being open. Agent keys may only update other issues inside a heartbeat run, so a refused direct close hands the task to the agent through pendingCloses(). */
  async resolve(marker: string, note: string): Promise<void> {
    const row = this.get(marker);
    // A task still waiting to be created is cancelled here too, so a later retry does not file a review for a decision already made.
    if (!row || (row.status !== "open" && row.status !== "pending_create")) return;
    // A task the user already closed is not an error and gets no further comment.
    if (this.api && row.issue_id) {
      try {
        const issue = await this.api.getIssue(row.issue_id);
        if (issue?.status === "done" || issue?.status === "cancelled") {
          this.db.prepare("UPDATE external_tasks SET status = 'closed', updated_at = ? WHERE marker = ?").run(nowIso(), marker);
          return;
        }
      } catch {
        // Unknown issue state: record the resolution locally and let the close attempt below decide.
      }
    }
    const payload = { ...(JSON.parse(row.payload_json) as Record<string, unknown>), resolution_note: note };
    this.db
      .prepare("UPDATE external_tasks SET status = 'resolved', payload_json = ?, updated_at = ? WHERE marker = ?")
      .run(JSON.stringify(payload), nowIso(), marker);
    if (row.status === "pending_create") return;
    if (this.api && row.issue_id) {
      try {
        await this.api.addComment(row.issue_id, note);
        await this.api.setStatus(row.issue_id, "done");
        this.db.prepare("UPDATE external_tasks SET status = 'closed', updated_at = ? WHERE marker = ?").run(nowIso(), marker);
      } catch (err) {
        this.log.info({ marker, err: String(err).slice(0, 200) }, "task resolved locally; the agent will close it in Paperclip");
      }
    }
  }

  noteProblem(marker: string, commentId: string, message: string): void {
    const row = this.get(marker);
    if (!row) return;
    const payload = JSON.parse(row.payload_json) as Record<string, unknown> & { problems?: { comment_id: string; message: string; reported: boolean }[] };
    payload.problems ??= [];
    if (payload.problems.some((p) => p.comment_id === commentId)) return;
    payload.problems.push({ comment_id: commentId, message, reported: false });
    this.db.prepare("UPDATE external_tasks SET payload_json = ?, updated_at = ? WHERE marker = ?").run(JSON.stringify(payload), nowIso(), marker);
  }

  /** The comments an open review task already holds that were applied or answered, so a later scan does not replay them against a revision that has since changed. */
  appliedComments(marker: string): string[] {
    const rows = this.db
      .prepare("SELECT cursor FROM sync_cursors WHERE name LIKE ?")
      .all(`${APPLIED_PREFIX}${marker}:%`) as { cursor: string }[];
    return rows.map((r) => r.cursor);
  }

  /** Records that a comment on a review task was applied or answered, once, so it is never replayed. */
  markApplied(marker: string, commentId: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO sync_cursors (name, cursor, updated_at) VALUES (?, ?, ?)")
      .run(`${APPLIED_PREFIX}${marker}:${commentId}`, commentId, nowIso());
  }

  private clearReopenNote(marker: string): void {
    const row = this.get(marker);
    if (!row) return;
    const { reopen_note: _note, reopen_description: _desc, ...rest } = JSON.parse(row.payload_json) as Record<string, unknown> & { reopen_note?: string; reopen_description?: string };
    this.db.prepare("UPDATE external_tasks SET payload_json = ? WHERE marker = ?").run(JSON.stringify(rest), marker);
  }

  private markReopened(marker: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sync_cursors (name, cursor, updated_at) VALUES (?, ?, ?)")
      .run(`${REOPENED_PREFIX}${marker}`, nowIso(), nowIso());
  }

  takeProblems(): { issue_id: string; issue_ref?: string; comment_id: string; comment: string }[] {
    const out: { issue_id: string; issue_ref?: string; comment_id: string; comment: string }[] = [];
    const rows = this.db.prepare("SELECT * FROM external_tasks WHERE status = 'open' AND payload_json LIKE '%\"reported\":false%'").all() as unknown as ExternalTaskRow[];
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown> & { problems?: { comment_id: string; message: string; reported: boolean }[] };
      for (const p of payload.problems ?? []) {
        if (p.reported || !row.issue_id) continue;
        p.reported = true;
        out.push({ issue_id: row.issue_id, issue_ref: row.issue_ref ?? undefined, comment_id: p.comment_id, comment: p.message });
      }
      this.db.prepare("UPDATE external_tasks SET payload_json = ? WHERE marker = ?").run(JSON.stringify(payload), row.marker);
    }
    return out;
  }

  async pendingCloses(limit = 10): Promise<{ issue_id: string; issue_ref?: string; comment: string }[]> {
    const rows = this.db
      .prepare("SELECT * FROM external_tasks WHERE status = 'resolved' AND issue_id IS NOT NULL ORDER BY updated_at LIMIT ?")
      .all(limit) as unknown as ExternalTaskRow[];
    const out: { issue_id: string; issue_ref?: string; comment: string }[] = [];
    for (const row of rows) {
      let status = "";
      try {
        status = this.api ? (await this.api.getIssue(row.issue_id!)).status : "";
      } catch {
        continue;
      }
      if (status === "done" || status === "cancelled") {
        this.db.prepare("UPDATE external_tasks SET status = 'closed', updated_at = ? WHERE marker = ?").run(nowIso(), row.marker);
        continue;
      }
      const note = (JSON.parse(row.payload_json) as { resolution_note?: string }).resolution_note ?? "Resolved.";
      out.push({ issue_id: row.issue_id!, issue_ref: row.issue_ref ?? undefined, comment: note });
    }
    return out;
  }

  private async tryCreate(marker: string, draft: TaskDraft): Promise<TaskOutcome> {
    if (!this.api) return { marker, state: "pending_create" };
    try {
      const issue = await this.api.createIssue({
        title: draft.title.slice(0, 200),
        description: renderTaskBody(draft, marker),
        labels: draft.labels,
        // Paperclip enforces uniqueness per company, so a retry after a lost
        // response returns the same issue instead of creating a second one.
        idempotency_key: `pw-${sha256(marker).slice(0, 32)}`,
        assignee_agent_id: draft.assignee_agent_id,
      });
      // A resolution that landed while this creation was in flight wins: close the issue it just made instead of
      // reopening the task. Paperclip returns the same idempotent issue to concurrent creations, so a failed update
      // alone does not mean resolved -- the row's current status decides. Its issue id is stored either way, so a
      // close that is refused here is handed to the agent through pendingCloses() instead of stranding the issue.
      const ts = nowIso();
      this.db
        .prepare("UPDATE external_tasks SET issue_id = ?, issue_ref = ?, updated_at = ? WHERE marker = ?")
        .run(issue.id, issue.identifier ?? null, ts, marker);
      const opened = this.db
        .prepare("UPDATE external_tasks SET status = 'open', updated_at = ? WHERE marker = ? AND status = 'pending_create'")
        .run(ts, marker);
      const row = this.get(marker);
      if (opened.changes === 0 && row && (row.status === "resolved" || row.status === "closed")) {
        try {
          await this.api.setStatus(issue.id, "done");
          this.db.prepare("UPDATE external_tasks SET status = 'closed', updated_at = ? WHERE marker = ?").run(nowIso(), marker);
        } catch (err) {
          this.log.info({ marker, err: String(err).slice(0, 200) }, "resolved review task left open in Paperclip");
        }
      }
      return { marker, issue_id: issue.id, issue_ref: issue.identifier, state: "created" };
    } catch (err) {
      this.log.warn({ marker, err: String(err) }, "task creation failed; will retry");
      return { marker, state: "pending_create" };
    }
  }
}
