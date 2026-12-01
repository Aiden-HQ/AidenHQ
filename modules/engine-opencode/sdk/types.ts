// The public contract types (spec §3.3.1). engine@1 additions marked "minor": optional for engines, always written by the runner.

export interface ExecutorDecl { contract: "executor@1"; url: string; auth: string }
export interface ReviewerDecl { contract: "reviewer@1"; url: string; auth: string }

export interface Caller { agent: string; roles: string[]; task?: string; run?: string; job?: string; module?: string }
export interface CardText { sentence: string; changes: string; reads: string; cost: string; tier: 0 | 1 | 2; panel: boolean;
                            kind: string; digest: string; requester: string; task: string;
                            /** A card waiting on the owner: its task's title, what was asked (`from`: the owner's own request a delegated task belongs to) and why it is his (kernel/src/card-context.ts). */
                            task_title?: string; asked?: { text: string; from?: string } | null; why?: string }

// job dir (read-write for the engine), the task folder is the engine's working directory
export interface JobSpec {     // <job dir>/job.json, written by the runner
  contract: "engine@1";
  job: string; agent: string; task: string;
  prompt: string;              // composed by the requesting module
  session?: string;            // resume a prior session id the engine reported
  model: { base_url: string; token_env: string; id: string; effort: string;   // token_env: AIDENHQ_MODEL_TOKEN (a box: its run token)
           api: "chat" | "responses";   // the gateway route the engine speaks: `chat` (chat/completions) when the active provider serves it, else `responses` (frozen at admission)
           models?: string[] };   // minor: the model ids the agent offers (its frozen authority's, those the active plan lists)
  // minor (filled): the job's frozen connections, each through the box gateway's proxy with the run token as X-Agent-Key; the
  // proxy enforces the tools, the list only names them
  mcp: { name: string; url: string; token_env: "AIDENHQ_RUN_TOKEN"; tools: string[]; tool_timeout_s?: number }[];
  env: string[];               // names of env vars set (jobcap secrets)
  limits: { timeout_s: number };
  web: boolean;                // minor: false when the job holds private data (no web search or fetch)
  state?: string;              // minor: the engine's own state folder (its sessions), read-write, as the box sees it
  // minor: a code-mode engine's (`tools: code`) connections as files: their folder and the index its instructions name; `mcp` is then empty
  tools?: { dir: string; index: string };
  sandbox: { kind: "box"; writable: string[]; network: boolean };   // minor: the boundary the engine runs in
  // minor: an engine that calls its vendor itself (no `gateway: true`) is metered at admission: the most it may spend, USD
  budget_usd?: number;
}
export type EngineEvent =      // <job dir>/events.jsonl, appended by the engine
  | { t: "progress"; text: string; plan?: { step: string; done: boolean; doing?: boolean }[]; steps?: { at: string; text: string }[] }
  | { t: "usage"; input: number; output: number; cached?: number; model: string; cost_usd?: number }   // minor: cost_usd, what the vendor says these tokens cost (an engine that calls its vendor itself)
  | { t: "session"; id: string }
  // minor on `final`: vendor_error, the run failed in its vendor's own words (its CLI's error result: a plan limit, a lost sign-in),
  // never the model's; and start, reads, the turn's routing like a reply's (where its words came from)
  | { t: "final"; text: string; vendor_error?: string; start?: number; reads?: string[] }
  | { t: "reply"; id: string; text: string; start?: number; end?: number; reads?: string[] }   // a long-lived session's finished turn: its last words, posted on the task (id: that text's own, once per turn), unless the job commented on its task between start and end (epoch ms; `reads`: the owner's comment ids the turn read)
  | { t: "turn"; busy: boolean };   // minor: a long-lived session's turn boundary (busy at its start, not busy once it ends), so a provider switch drains at a turn's end rather than guessing from gateway traffic
// <job dir>/inbox.jsonl, appended by the runner: { t: "comment"; from: string; text: string; comment?: string }   (only if live_input)
export interface InboxLine { t: "comment"; from: string; text: string; /** The owner's comment this line stands for (the kernel's `saw`): a turn reply names the ones it read. */ comment?: string }
// exit code: 0 = turn done; non-zero = failed (the runner reports, the requesting module decides retries)
