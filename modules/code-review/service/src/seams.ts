// The code-review service's three seams, each a small interface the engine is written against: where PRs and comments come from (github-mcp's
// internal read), what runs a review (the kernel's credential-free check job) and what posts it (the github module's poster). main.ts wires the real ones; tests use fakes.
export type ComboRef = { engine: string; model: string; effort: string; /** a skill option's, from the catalog */ harness?: string; skills?: { skill: string; args: string; also?: string[]; uncommitted?: boolean; tree?: string | false }[]; tools?: string[]; /** an engine option's own spend cap (deepsec), from the catalog */ max_cost_usd?: number };

export type Finding = {
  id: string; severity: "important" | "nit" | "pre_existing"; path: string; line: number; end_line?: number;
  title: string; why: string; evidence: string; fix_brief: string;
  option?: string; lens?: string;
  /** A ui.scan finding's place (page, width, theme, region) and its words: the change asked for and what the best product in the category does. */
  ui?: { page: string; width: number; theme: "light" | "dark"; region: string; change: string; best: string };
};
export type Review = {
  version: 1; repo: string; pr: number; base: string; head: string; engine: string; model: string; effort: string;
  incremental_from: string | null; full: boolean;
  coverage: { reviewed: string[]; excluded: string[]; incomplete: string | null; /** a tree run's eligible files and how many it confirmed reading */ counts?: { eligible: number; reviewed: number }; /** tools that failed in a tools run */ failed?: { id: string; why: string }[]; /** the tools that ran in a tools run */ options?: string[] };
  findings: Finding[];
  withheld: { important: number; nit: number; pre_existing: number };
  cost_usd: number; stale_guidance: string[];
  /** The run's model token's tokens, stamped by the kernel from the gateway's ledger (the result as read back; never posted). */
  tokens?: { input: number; cached: number; output: number };
  fixed?: string[];
  /** Findings closed by an answer (fixed, disputed, …) whose fix or reason the recheck found unsafe or malicious: open again.
   * Each names the part of the answer that is unsafe and the defect still there at the head (`line`: where it is now). */
  unsafe?: Unsafe[];
  setup?: Record<string, string>;
  target?: "tree" | "pr";
};

/** `base` is the base branch's commit the PR is against. */
export type PullRequest = {
  repo: string; number: number; head: string; base: string; base_ref: string; draft: boolean;
  fork: boolean; author: string; open: boolean; url: string;
  merged?: boolean;
  /** A stranger's words: shown as plain text, never in a task title; title and body reach a review only fenced as data (intent). */
  title?: string; body?: string;
  association?: string; own?: boolean;
  /** The association was raised to COLLABORATOR from the author's write access (a private org member): a caller's raw read can't confirm it. */
  elevated?: boolean;
};
export type PrFile = { path: string; previous?: string; additions: number; deletions: number };
/** A PR conversation comment; its body is a stranger's text. */
export type PrComment = { id: string; number: number; author: string; body: string; created_at: string };
export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export interface PrSource {
  open(repo: string): Promise<PullRequest[]>;
  get(repo: string, number: number): Promise<PullRequest>;
  /** One consistent read of a PR and its files (its risk tier's facts): `moved` when the head or base moved during the read. Over 3,000
   * files the list is empty (`changed_files` says how many). */
  snapshot(repo: string, number: number): Promise<{ moved: true } | { pr: PullRequest; changed_files: number; files: PrFile[] }>;
  comments(repo: string, since: string): Promise<{ comments: PrComment[]; cursor: string }>;
  /** The login's permission on the repo now (never cached: a revoked one counts at once). */
  permission(repo: string, login: string): Promise<Permission>;
  compare(repo: string, base: string, head: string): Promise<{ merge_base: string; status: "ahead" | "behind" | "identical" | "diverged" }>;
  /** A fingerprint of the PR's own change at `head` (GitHub's diff of `base`...`head`: each file's status, name and patch,
   * hunk headers included), or null when GitHub can't show all of it (a file without a patch, 300 files or more). Two heads with
   * the same fingerprint over their own merge bases make the same change: a bare rebase. */
  patchId(repo: string, base: string, head: string): Promise<{ id: string | null }>;
  /** The PR's merge base with `head` (what the PR changes), open or merged: never the PR's recorded base sha, which goes stale. */
  mergeBase(repo: string, number: number, head: string): Promise<{ merge_base: string }>;
  /** Who a review on the repo would post as: the owner's sign-in once GitHub is connected; null: nobody. */
  postable(repo: string): Promise<{ identity: "owner" | null; org: string }>;
  repos(q: string): Promise<{ repo: string; private: boolean; url?: string }[]>;
  /** The PR's review threads: the finding its marker names, its first comment's id and the replies (strangers' text). Whether a
   * thread is Aiden's own is the service's record (its comments table), never this. */
  threads(repo: string, number: number): Promise<Thread[]>;
}
/** One event of the kernel's log of the github change feed (kernel/src/events.ts LoggedEvent): what the watcher reads of it.
 * `text` and `author` are a stranger's. */
export type FeedEvent = { seq: number; resource: string; id: string; kind: string; author?: string; text?: string; truncated?: boolean; data?: Record<string, unknown> };
/** The log after `after` (the last seq handled); no `after`: no events and `next` at the log's end (the watermark). `gap`: rows
 * after `after` were pruned (kept 3 days). */
export type Feed = (after?: number) => Promise<{ events: FeedEvent[]; next: number; gap: boolean }>;
export type Thread = { finding: string | null; comment: number; replies: { id: number; author: string; body: string }[];
  /** Where the thread sits, who opened it and its first comment's text (data: another reviewer's or a person's). */
  path?: string; line?: number | null; author?: string; body?: string; resolved?: boolean; outdated?: boolean;
  /** The run whose file comment is it (its `aidenhq-review-run` marker), or null. A thread code review posted carries the id of the
   * run that posted it, which is what maps a reply to the finding; an agent posting as the App carries its own run's id. */
  run?: string | null;
  /** The code host's identity check alone (the first comment has a finding marker and is by the owner or the App). The service does
   * not accept it on its own: an agent job can post as the App too. The service's `comments` record, or the run marker naming a run
   * it posted, is the authority for a thread it posted; this only ever confirms one. */
  ours?: boolean };

export type ReviewSpec = {
  repo: string; number: number; base: string; head: string; combo: ComboRef;
  target: "pr" | "tree";
  /** The check job: `code-review` (one model option or combo, metered), `code-review-tools` (the selected tool options,
   * token-free), `code-review-plan` (a repo review's area plan, metered: combo.model is the planner's), or the ui.scan option's two
   * steps: `code-review-ui` (the repo's app captured, token-free) then `code-review-ui-review` (the captures reviewed, metered). */
  profile: "code-review" | "code-review-tools" | "code-review-plan" | "code-review-ui" | "code-review-ui-review";
  /** A repo review run's id: part of its check's spec, so two reviews of one commit are two checks. */
  run?: string;
  tools?: Record<string, unknown>;
  option?: string; lens?: string;
  setup_files?: Record<string, string>;
  deepsec_data?: string;
  ui?: string;
  /** A repo review run's area of the plan (it sees only those files), the plan's areas a whole-repo option is given, and (the
   * plan run) the catalog's stack tags with their globs. */
  area?: { id: string; name: string; files: Record<string, string[]> }; area_map?: unknown; /** The area's files not read since they changed or never read: changed first (`changed` of them), then never reviewed; `more` left off to fit. */ unseen?: { files: string[]; changed: number; more: number }; stacks?: Record<string, string[]>;
  merge_base: string;
  focus: string | null; incremental_from: string | null; full: boolean;
  /** The PR's title and description (its author's words, fenced as data in the brief): what it states as intended. "" for a fork's. */
  intent: string;
  threads: string;
  /** The PR's still-open findings, rechecked at this head and given to the finders as already reported (the batch's first
   * mandatory run, else its first). `gating`: an important one a mandatory run found, rechecked whatever the change touched;
   * `claim`: one closed by an answer on its thread, rechecked only for a fix or reason that is unsafe. */
  previous: { id: string; severity: string; path: string; line: number; title: string; why?: string; evidence?: string; gating?: boolean; claim?: string }[];
  /** Its combo is mandatory (a new important finding of it may restate only a gating one). */
  mandatory: boolean;
  ignore: string[]; max_nits: number;
};
/** `box_at`: when its check job got its box (ISO; queueing before it is not the run's work), once it has one. `billed_usd`: what the kernel billed the run's check job (its gateway calls), never anything the box wrote. Absent: unknown, and
 * the run is charged nothing. `waiting`: its check job has no computer yet. A running one's is its spend so far. */
export type RunResult =
  | { state: "running"; billed_usd?: number; waiting?: boolean; box_at?: string }
  | { state: "done"; review: Review; billed_usd?: number; box_at?: string }
  | { state: "failed"; why: string; billed_usd?: number; box_at?: string };
export interface ReviewRunner {
  start(spec: ReviewSpec): Promise<{ check: string }>;
  result(check: string): Promise<RunResult>;
  /** Ends a running check now; asked again until its result no longer reads running. */
  stop(check: string): Promise<void>;
  input(data: Buffer): Promise<string>;
  kept(check: string): Promise<Buffer | undefined>;
}

export type Ack = {
  repo: string; number: number; head: string;
  state: "queued" | "running" | "done" | "skipped" | "failed" | "answered" | "classified";
  tier?: { tier: "skip" | "trivial" | "standard" | "sensitive"; why: string };
  answer?: "help" | "always" | "focus" | "focus_cleared" | "no_review";
  run?: string; combo?: ComboRef; why?: string;
  counts?: { important: number; nit: number; pre_existing: number; cost_usd: number; /** the run covered only part of the head (its review says so) */ partial?: true };
  review?: string;
};
export type Status = { repo: string; number: number; head: string; reason: string; important: number; partial?: true };
export type PostNeed = { cause: string; org?: string; url?: string; scope?: string };
export type Unsafe = { id: string; why: string; line?: number };

export type Posted = {
  state: "posted" | "pending" | "refused"; why?: string; /** its kernel write record */ write?: string;
  /** A refusal that wasn't the AI reviewer's (stale after a restart, a failed GitHub call): filing it again may post it. */
  retry?: boolean;
  url?: string; resolved?: number; identity?: "owner" | "app";
  /** The comment ids it opened (its threads' first comments): what makes a thread Aiden's own. */
  comments?: number[];
  ack?: number;
  need?: PostNeed;
};
export interface Poster {
  /** One GitHub review for the run's head: a thread per finding, the summary with the severity line and commands;
   * `target`: where it goes, from the run itself (the poster never takes its target from the review body); `previous`: the last
   * review posted on this PR (its threads are the ones Aiden may resolve). */
  post(p: { run: string; target: { repo: string; number: number; head: string; once?: boolean }; review: Review; previous: Review | null; gated: boolean; own?: number[]; ack?: number;
    tier?: { tier: string; why: string }; first?: boolean }): Promise<Posted>;
  /** The commit status aidenhq/review on a gated repo's PR head: its final verdict's reason and the open important findings (a Tier 0
   * write: fixed words). */
  status(s: Status): Promise<Posted>;
  ack(a: Ack & { ack?: number }): Promise<Posted | undefined>;
  reply(p: { repo: string; number: number; head: string; comment: number; body: string }): Promise<Posted>;
  outcome(write: string): Promise<Posted>;
  close(repo: string, number: number, why: string, run?: string): Promise<void>;
  /** One message to whoever asked for a one-off batch: a notice on their task when an agent asked from one (it wakes it), else
   * the owner. "closed": the task was already closed, so the caller has to reach the owner instead. */
  notify(n: { task?: string; text: string; dedupe_key: string }): Promise<"sent" | "closed">;
}

export interface CodeHost {
  /** A repo at a ref (snapshot): the commit it resolved (`HEAD`: the default branch's head) and the tree's file paths; `onCommit` hears the commit as soon as it is known, before the listing is read. */
  tree(repo: string, ref: string, onCommit?: (sha: string) => void): Promise<{ sha: string; paths: string[] }>;
  setupBranch(repo: string, branch: string): Promise<{ tip: string; files: Record<string, string> } | undefined>;
  /** Asks for the deepsec setup PR (codehost.setup): github files its own Tier 1 write, on a new branch off the default branch's head, and closes an earlier setup PR. */
  setup(b: { repo: string; files: Record<string, string> }): Promise<unknown>;
}
export type ReportIn = { repo: string; title: string; content: string; versionNote: string };
export type ReportOut = { state: "pending" | "done" | "refused"; write: string; documentId?: string; url?: string; version?: number; why?: string };
export interface Publisher {
  file(r: ReportIn): Promise<ReportOut>;
  outcome(write: string): Promise<ReportOut>;
}
