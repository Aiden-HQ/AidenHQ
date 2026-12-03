export interface IssueRef {
  id: string;
  identifier?: string;
  status: string;
}

export interface IssueComment {
  id: string;
  body: string;
  author: "user" | "agent" | "system";
  created_at: string;
}

export interface CreateIssueInput {
  title: string;
  description: string;
  labels: string[]; // label names; created on demand
  idempotency_key: string;
  assignee_agent_id?: string;
}

export interface PaperclipApi {
  createIssue(input: CreateIssueInput): Promise<IssueRef>;
  getIssue(id: string): Promise<IssueRef>;
  listComments(issueId: string): Promise<IssueComment[]>;
  addComment(issueId: string, body: string): Promise<void>;
  setStatus(issueId: string, status: "todo" | "in_progress" | "in_review" | "done" | "cancelled" | "blocked"): Promise<void>;
  /** Replaces the description a reopened review shows, so its numbered candidates match the ones replies are read against. */
  updateIssue(issueId: string, fields: { description?: string }): Promise<void>;
  ping(): Promise<boolean>;
  runRoutine(title: string): Promise<void>;
}
