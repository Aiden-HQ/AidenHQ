import type { ShownState } from "./legacy/task-state";
import type { TaskRef, Working } from "./legacy/activity";
import type { Assignee } from "./legacy/board";
import type { CrewMember } from "./legacy/crew";
import type { FileView } from "./legacy/files";
import type { About } from "./legacy/home";
import type { Label } from "./legacy/paperclip";
import type { RecurringView } from "./legacy/recurring";
import type { GradeShown, Milestone } from "./legacy/task-truth";
export type Bucket = "triage" | "today" | "tomorrow" | "later" | "backlog";

export interface Card {
  id: string;
  identifier: string;
  /** The admin (not the owner) who created it. */
  by?: string;
  title: string;
  status: string;
  priority: string;
  labels: { name: string; color: string }[];
  assignee: string | null;
  /** The agent that filed it, when an agent did. */
  filedBy: string | null;
  executor?: { model?: string; effort?: string };
  unread: boolean;
  createdAt: string;
  activityAt: string;
  scheduled?: { date: string; bucket: Bucket };
  recurring?: { summary: string; nextRunAt: string | null; paused: boolean };
  /** In Today: workdays carried over unfinished. */
  carried?: number;
  /** An agent is working on it now, or the runner has it queued. */
  working?: Working;
  /** The agents on the task. */
  crew?: CrewMember[];
  /** The kernel's state of the task. */
  state?: ShownState | null;
  /** Ids the filters match. */
  labelIds: string[];
  projectId: string | null;
}

/** An Agent work card (services/board/src/board.ts WorkCard): one issue, never folded, in its kernel lane. */
export interface WorkCard extends Card {
  state: ShownState | null;
  /** The delegating task's identifier, for a sub-task. */
  parent: string | null;
  /** The agents working in its sub-tasks (agent ids). */
  crewIds: string[];
  closedAt: string | null;
  /** An older search hit (search.ts): whether My day may show it (assigned to the owner or a crew agent). */
  mine?: boolean;
  /** An older search hit's close is inside the board's window (Agent work may lack the task; My day never does). */
  recent?: boolean;
}

/** The install's spend against its two limits (the owner's day and month: midnight in the owner's timezone). */
export type SpendNow = { day: { spent: number; cap: number }; month: { spent: number; cap: number } };
export interface Board {
  buckets: Record<Bucket, Card[]>;
  /** Agent work: every open issue and those the kernel saw close in the last 48 hours, each its own card. */
  work: WorkCard[];
  /** The kernel snapshot's time: every lane is as of then. */
  asOf: string;
  /** A Paperclip list hit its bound: the board shows only the newest tasks. */
  incomplete: boolean;
  /** The company's projects; null when the catalog couldn't be read (the Project filter is unavailable). */
  projects: { id: string; name: string }[] | null;
  brief: { id: string; identifier: string; title: string; description: string } | null;
  done: Card[];
  recurring: Card[];
  assignees: Assignee[];
  labels: Label[];
  prefix: string;
  timezone: string;
  /** The owner's time_format setting: "12h" (default) or "24h". */
  timeFormat?: "12h" | "24h";
  /** Slack host → the ID its slack:// links need. */
  slackTeams: Record<string, string>;
  /** The next workday, when Tomorrow rolls into Today. */
  rollsOn: string;
  rollsTomorrow: boolean;
  /** Agent sessions running now. */
  agentsActive: number;
  /** The install's model spend against its two limits (settings.spend_day_usd, spend_month_usd: the owner's day and month); null without the kernel. */
  spend?: SpendNow | null;
  /** Google sign-in per account; null when the board can't ask. */
  google: { accounts: GoogleAccount[]; error?: string; client?: boolean } | null;
  /** The modules' sign-ins (board.signins): each one's banner text and state (null when the board can't ask). */
  signIns: { id: string; label: string; missing: string; stopped: string; status: SignInStatus | null; offer?: boolean; mode?: "device" | "qr"; disconnect?: true }[];
}

/** A sign-in through an MCP proxy (Glean, Grafana, ClickHouse, Jira). */
interface SignInStatus {
  login?: string;
  /** `time`: an ISO instant shown after `value` in the viewer's local time. An action's `href` is the vendor's https page or a
   * board path (`#/...`); anything else isn't rendered. */
  lines?: { label: string; value: string; time?: string; state: "ok" | "warn" | "error"; action?: { label: string; href?: string; reconnect?: true } }[];
  /** "none": the connection signs in to nothing (e.g. Grafana with grafana_source: local). */
  state: "missing" | "ok" | "expired" | "unknown" | "none";
  /** Whether the service is set up (GLEAN_MCP_URL, GRAFANA_URL, CLICKHOUSE_MCP_URL): without it there's no banner. */
  configured: boolean;
  since: string;
  detail?: string;
}

interface GoogleAccount {
  email: string;
  primary: boolean;
  state: "unknown" | "ok" | "expired" | "error";
  since: string;
  detail?: string;
}

export interface CommentView {
  id: string;
  body: string;
  author: { kind: "me" | "board" | "agent" | "user"; name: string };
  /** The admin (not the owner) who wrote it. */
  by?: string;
  createdAt: string;
}

export interface IssueView extends Omit<Card, "scheduled" | "recurring" | "working" | "crew"> {
  working: Working | null;
  description: string;
  bucket: Bucket | null;
  /** Why an agent placed it in its column (first-pass triage), until the owner moves it. */
  placed?: { by: string; reason: string } | null;
  editable: boolean;
  /** Settled out of the active lists (finished work the owner put away). */
  settled?: boolean;
  labelIds: string[];
  replyTarget: string;
  scheduled: { date: string; bucket: Bucket; position: "top" | "bottom" } | null;
  recurring: RecurringView | null;
  comments: CommentView[];
  files: FileView[];
  parent: TaskRef | null;
  /** The agents on this task, with each one's latest word. */
  crew: (CrewMember & { said: { text: string; at: string } | null })[];
  /** What done means and whether it is met (src/task-truth.ts); `none` when the task has no grade row. */
  grade: GradeShown;
  /** The task's own recorded milestones, oldest first. */
  milestones: Milestone[];
  /** What the task's description says about its source, reason and suggested action (home.ts aboutTask). */
  about: About;
  /** After a reply: the agent's part a message that @-mentioned them went to, instead of this chat. */
  movedTo?: string;
}

/** The kernel's state of a task as the board shows it (services/board/src/task-state.ts): null when it has no facts for the task. */
export type { ShownState };

export type { Assignee, Update } from "./legacy/board";

