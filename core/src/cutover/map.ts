// The legacy store map (plan "Legacy store mapping"): what every table of every legacy SQLite store becomes. The census
// diffs the stores it finds against this table: a store, table or file this file does not name is kept untouched in the
// legacy archive (archive.ts), so every official module's data must be named here (cutover-census.test.ts checks it).
// Kept as data; the importer's shells read it, `decide.ts` holds the mappings that branch.

import { z } from "zod";

/**
 * The one legacy release the importer reads (Decision 11): the product sha our instance runs at cutover (an install pinned by
 * sha records no release name, so `name` is optional). The `core-*` candidate that cuts our instance over names it when it is
 * cut (release-core's `legacy_sha`, baked into the image as AIDENHQ_LEGACY_SHA); an image cut without one refuses every import.
 */
export const LEGACY_RELEASE: { name?: string; sha: string } = { sha: /^[0-9a-f]{40}$/.test(process.env.AIDENHQ_LEGACY_SHA ?? "") ? (process.env.AIDENHQ_LEGACY_SHA ?? "") : "" };

/**
 * Legacy vault files the new core reads under a known name (legacy file → new vault name), copied by the tail stage. Only a
 * secret whose new shape is the same raw value is here; every other legacy secret is listed by name and connected again.
 */
export const VAULT_NAMES: Record<string, string> = {
  openrouter_key: "openrouter_key",
  // The tunnel credentials legacy's cloudflare exposure wrote at the vault's root.
  "cloudflared_credentials.json": "cloudflared_credentials.json",
  // The GitHub App legacy's admin page made into the github module's vault dir: the new core's mint reads it at the root.
  "modules/github/github-app/app_id": "github-app/app_id",
  "modules/github/github-app/key.pem": "github-app/key.pem",
};

/** Who carries a legacy table across: a core import stage, a module's `legacy_import` (Task 7), or nobody, with why. */
export type Fate =
  | { fate: "import"; into: Into }
  | { fate: "module"; module: string }
  | { fate: "dropped"; why: string }
  | { fate: "retired"; why: string };
export type Into =
  | "identity"
  | "tasks"
  | "projects"
  | "markers"
  | "memory"
  | "spend"
  | "settings"
  | "board"
  | "events"
  | "cursors"
  | "routing"
  | "obligations"
  | "writes"
  | "apps"
  | "vault";

const imp = (into: Into): Fate => ({ fate: "import", into });
const mod = (module: string): Fate => ({ fate: "module", module });
const drop = (why: string): Fate => ({ fate: "dropped", why });
const HISTORY = drop("run history (spec 11.3)");
const CACHE = drop("derived or cached state the new core rebuilds");
const REMINTED = drop("credentials are re-minted by the new core");
const allOf = (names: string[], f: Fate): Record<string, Fate> => Object.fromEntries(names.map((n) => [n, f]));

/** Every SQLite store, by path under the legacy root, and the fate of each of its tables. */
export const STORES: Record<string, Record<string, Fate>> = {
  "data/kernel/kernel.db": {
    ...allOf(
      ["applies", "caps", "checks", "escalations", "filed", "job_migrations", "job_refusals", "job_untrusted", "jobtool_reviews", "jobtools", "pc_writes", "provenance", "provenance_intents", "provenance_ops", "provenance_windows", "reply_latency", "runs", "summon_sends", "swept", "task_facts_seen", "task_filers", "task_notices", "update_notices", "unblocking"],
      HISTORY,
    ),
    ...allOf(
      ["answer_claims", "board_routines", "channel_noticed", "channel_noticed_content", "chat_reopen", "cost_rollup", "cost_state", "dispatch_since", "kernel_once", "kernel_pids", "lane_owner_posts", "model_cooldown", "notify_brake", "ops_audit", "ops_pauses", "ops_state", "owner_lines", "project_backfilled", "project_pending", "wake_cursor", "wake_dispatchers", "wake_first", "wake_tasks"],
      CACHE,
    ),
    ...allOf(["app_tokens", "channel_tokens", "ci_tokens"], REMINTED),
    owner_secrets: drop("secrets move by the cutover verb's vault map (Task 9)"),
    ...allOf(["connection_revisions", "connection_schemas", "connection_state", "connection_waits", "listed_connections"], drop("connections re-register from module manifests; credentials move by the vault map (Task 9)")),
    ...allOf(["advisories", "advisory_notices"], drop("marketplace advisories are fetched again by the ported feature")),
    routing_experiments: { fate: "retired", why: "the routing tuner is retired (2026-12-06)" },
    channel_kv: drop("the old channel layer's own bookkeeping (offsets, last-seen markers); the new channels keep theirs"),
    // A message still queued is owed to the owner: carried as an owner notice (importObligations).
    channel_outbox: imp("obligations"),
    team_routes: { fate: "retired", why: "routing reads load and continuity from the tasks themselves; the routing tuner that read it is retired (2026-12-06)" },
    calls: imp("spend"),
    spend_day: imp("spend"),
    spend_task: imp("spend"),
    project_repos: imp("projects"),
    project_tasks: drop("a task's project is read from Paperclip"),
    facts: imp("tasks"),
    fleet_pauses: imp("settings"),
    event_scopes: imp("cursors"),
    ...allOf(["summons", "summon_lines"], imp("routing")),
    summon_events: drop("which events a summons consumed: its claim carries the positions it holds"),
    ...allOf(["records", "write_objects"], imp("writes")),
    ...allOf(["wakes", "jobs", "wait_parks", "wait_holds", "owner_notify"], imp("obligations")),
  },
  "data/kernel/events.db": { events: imp("events"), meta: imp("events"), readers: imp("cursors"), ranges: drop("a reader redelivers from its acked position; a range only says how far a run had read"), dispatches: HISTORY, seen: CACHE },
  "data/kernel/auth/auth.db": {
    ...allOf(["user", "account", "twoFactor"], imp("identity")),
    // No legacy session reaches the new core (Review Focus 8): the owner signs in once with the same password and TOTP.
    ...allOf(["session", "handoff_session", "ui_session", "test_session", "test_account", "test_audit", "setup_token", "verification", "totp_spent"], drop("sessions and sign-in scratch are not carried; the owner signs in once")),
    ...allOf(["oauthAccessToken", "oauthClient", "oauthClientAssertion", "oauthClientResource", "oauthConsent", "oauthRefreshToken", "oauthResource"], drop("MCP OAuth clients connect again to the new core's OAuth provider")),
    ...allOf(["app_access_log", "app_defaults", "app_requests", "app_roles"], mod("apps-platform")),
  },
  "data/board/board.sqlite": {
    ...allOf(["home_seen", "home_snoozes", "placements", "seen"], imp("board")),
    // A settled chat carries as the chat's `settled_at` (tasks step); a settled task is a closed one already.
    settled: imp("tasks"),
    scheduled_moves: imp("obligations"),
    views: { fate: "retired", why: "saved boards are dropped (2026-12-06)" },
    // The first grader's tables, unread since grading moved to its own store (grades.sqlite) on 2026-11-16.
    ...allOf(["grades", "grade_resubmits"], drop("the first grader's rubric checks, unread by legacy since grading moved to its own store: history")),
    ...allOf(["approval_batches", "approvals", "authored", "repeats", "stale_mentions"], CACHE),
    // Of its keys `organisation` (the chosen organisation, whose shared clients the vault holds) is carried, as the `organisation` setting,
    // and the sign-ins' redirect memory (`signin_redirect:*`, `google_client:*`), as `core.signin_redirects` (the credentials step).
    meta: imp("settings"),
  },
  "data/modules/chat-lane/lane/lane.sqlite": { lane_owed: imp("obligations"), lane_wakes: imp("obligations"), lane_turns: HISTORY, kv: CACHE },
  "data/modules/owner-channel/slack-live/lane.sqlite": { lane_owed: imp("obligations"), lane_wakes: imp("obligations"), lane_turns: HISTORY, lane_messages: HISTORY },
  "data/modules/intake/intake/intake.db": {
    // Core carries the open ones as task markers; Intake keeps its own copy of the table (its readers use it).
    markers: mod("intake"),
    ...allOf(["batches", "counts", "decisions", "effects", "meta", "outbox", "pending", "processed", "proposals", "replies", "rules"], mod("intake")),
  },
  // `kv` holds the notifier's bookkeeping and its unread digest entries: those are carried as notices (importObligations), the rest dropped.
  "data/modules/owner-channel/notify/notify.sqlite": { told: HISTORY, kv: imp("obligations"), waiting: imp("obligations") },
  // Legacy's job dispatcher's conversation state; the core's work engine dispatches itself and keeps its own (core/src/work).
  "data/modules/dispatch/dispatch/dispatch.sqlite": {
    seen: drop("the newest comment each task's last job saw: the core's work items carry the input revisions each attempt read (core.inputs)"),
    delivered: drop("comments a running job took as live input: the core feeds a live attempt its task's new inputs by revision"),
    greeted: drop("tasks told they had no request: the core tells an empty task's asker once (greetEmpty)"),
    summarized: drop("the sub-task batches already summarised to their parent: the core tells the requester once per child attempt, keyed (tellRequester)"),
    escalated: drop("the blocked episode last escalated per task: the core tells the requester once per failed or asking attempt, keyed by the attempt, so a legacy episode never fires again"),
    stopped: drop("why the dispatcher stopped a job, until its outcome posted: the core's attempt ledger records each stop"),
    turns: drop("the turns of each job already read: the core's attempts keep their own steps"),
  },
  // The Slack module's whole store: the owner's pairing is read by the core's own step (`pairings`) too, and the module
  // carries the command DM it was made in.
  "data/modules/slack/slack-live/slack-live.sqlite": allOf(["events", "kv", "notify_sent", "outbox", "pair_codes", "pair_events", "pair_owner", "pair_wrong", "thread", "urgent_dms"], mod("slack")),
  "data/modules/owner-channel/slack-live/slack-live.sqlite": {
    events: drop("the old Slack bot's inbound queue; its events were forwarded to the kernel's event log, which the cutover carries"),
    kv: drop("the old bot's socket and offset bookkeeping; the new source starts its own"),
    notify_sent: drop("a ledger of notices already sent per task; the core's notice queue keeps its own"),
    thread: drop("maps a Slack message to the old chat's issue; the chat is the core's tasks now"),
    urgent_dms: drop("when an urgent DM was last posted per thread, a rate guard that ages out"),
  },
  "data/modules/channel-telegram/telegram/telegram.sqlite": allOf(["events", "kv", "notify_sent", "pair_code", "thread", "urgent_dms"], mod("channel-telegram")),
  "data/modules/telegram/telegram-live/telegram-live.sqlite": allOf(
    ["agent_pending", "agent_sent", "backfill", "checkpoint", "ingested", "kv", "message_edits", "msg_root", "outbox", "send_log", "summoned_chats", "writes"],
    mod("telegram"),
  ),
  "data/modules/whatsapp/whatsapp-live/whatsapp-live.sqlite": allOf(
    ["agent_sent", "alias", "card_msg", "chat", "contact", "ingested", "kv", "message", "msg_thread", "outbox", "send_log", "summoned_chats", "writes"],
    mod("whatsapp"),
  ),
  "data/modules/code-review/reviews/code-review.sqlite": allOf(
    ["area_seen", "askers", "batches", "comments", "covered", "cursors", "cutoffs", "dispositions", "due", "findings", "judges", "prs", "replies", "reviews", "runs", "seen", "setups", "statuses"],
    mod("code-review"),
  ),
  "data/modules/grading/grades/grades.sqlite": allOf(["grade_resubmits", "rubrics"], mod("grading")),
  "data/modules/meetings/ops-mcp/state.sqlite": allOf(
    ["_health", "drive_registrations", "external_tasks", "match_decisions", "meeting_sources", "meeting_targets", "meetings", "processing_runs", "routing_memory", "schema_version", "sources", "sync_cursors"],
    mod("meetings"),
  ),
  // Devices are carried by the pairings step: `core.push_subscriptions` is the core's, a module cannot write it.
  "data/modules/channel-push/push/push.sqlite": { device: imp("identity") },
  "data/modules/warehouse/search/search.db": allOf(["search_dirty", "search_meta"], CACHE),
  "data/modules/design/evidence/design.sqlite": allOf(["deploys", "issues", "runs"], mod("design")),
  "data/modules/notion/notion-sync/notion-sync.sqlite": { outbox: mod("notion") },
  "data/modules/linear/linear-sync/linear-sync.sqlite": { outbox: mod("linear") },
  "data/apps-mcp/apps-mcp.sqlite": allOf(["builds", "deploys", "incidents", "ports", "previews", "running", "shots", "withheld"], mod("apps-platform")),
  "data/modules/sessions/sessions/sessions.db": allOf(["meta", "watches"], { fate: "retired", why: "the Sessions module is retired (2026-12-06)" }),
};

/**
 * Module state kept in a JSON file rather than a SQLite store (`state.json` of a legacy service), by path under the legacy
 * root. A module that owns one declares it in `legacy_import.files` like a store.
 */
export const JSON_STATE: Record<string, Fate> = {
  "data/modules/aria/aria/state.json": mod("aria"),
  "data/modules/maintainer/maintainer/state.json": mod("maintainer"),
  "data/modules/ship/ship/state.json": mod("ship"),
  "data/modules/fleet-steward/steward/state.json": mod("fleet-steward"),
  // Written by the stage-copy, never by legacy: the notes the owner edited by hand in the notes vault (core/src/cutover/copy.ts).
  "data/modules/meetings/notes/state.json": mod("meetings"),
  // Which task opened each PR the code host opened (`held`: the publisher's own `ship:stop`): the github module keeps it as pr_tasks.
  "data/modules/github/cache/pr-tasks.json": mod("github"),
  // The model step's state: the provider and its picks carry as settings (the models step); the sign-in's own state stays behind.
  "data/kernel/provider.json": imp("settings"),
  // Read by name by the import steps (copy.ts FILES): the gate's per-app roles (apps), the push keys (vault).
  "data/gate/accounts.json": imp("apps"),
  "data/modules/channel-push/push/vapid.json": imp("vault"),
  "data/apps-mcp/event-outbox.json": drop("the apps platform's queue of events not yet in the kernel's log: empty while legacy keeps up, and the new platform emits its own"),
  "data/bundle-state.json": drop("the legacy compiler's record of its last bundle: the new core has no compile step"),
  "data/modules/ship/ship/loop.json": drop("Ship's watcher bookkeeping: its rounds read each PR's facts afresh"),
  "data/modules/ship/ship/sweep.json": drop("when Ship last swept merged branches: the new sweep runs once early, and sweeping is idempotent"),
  "data/modules/ship/ship/contributor-prs.json": drop("quiet-PR nudges: the feed's first read starts a quiet watch for every person's PR open then (Ship's import says so)"),
  // Legacy's release checker: `auto`, `timezone` and `timeFormat` are copies it took of instance.yaml's settings on each check
  // (which the settings step carries); the rest is its bookkeeping.
  "data/codehost/churn.json": drop("the local code host's per-repo churn cursor: its first pass reads the recent commits again"),
  "data/fleet-paused.json": drop("a hand-run fleet pause's record of what it paused: the cutover drains the runners itself, and a routine's pause is Paperclip's"),
  "data/updates/state.json": drop("the release checker's copies of instance.yaml's auto_update, timezone and time_format (carried from instance.yaml by the settings step) and its bookkeeping: current, running, differs, checkedAt, available, error, checkFailed, last, failed, ready, flight, events, asking, hopRetry, moved"),
};

/**
 * Whole stores no table-level row names: Paperclip's runtime homes (Paperclip is read from its dump, Decision 5), app
 * volumes (the cutover verb copies them), Grafana's own database and the scanner's cache.
 */
export const STORE_PREFIXES: { prefix: string; fate: Fate }[] = [
  { prefix: "data/paperclip/", fate: drop("Paperclip's runtime homes; Paperclip itself is read from its dump") },
  // A kube install's app volumes: the cutover verb copies each into its app's new one (cutover/apps.ts). Any other store under
  // `data/apps/` is archived.
  { prefix: "data/apps/.volumes/", fate: drop("app volumes: the cutover verb copies each into its app's new volume") },
  { prefix: "data/apps/.platform/", fate: drop("the platform's checkouts of each app's repository: the new core builds from the repository") },
  { prefix: "data/modules/monitoring/", fate: mod("monitoring") },
  // Read whole by the memory step (copy.ts DIRS).
  { prefix: "data/kernel/memory/", fate: imp("memory") },
  // Carried whole by the cutover verb into Primer's own volumes (release-pins.json `foreign.primer.legacy`).
  { prefix: "data/modules/primer/", fate: drop("Primer's documents and database: the cutover verb copies them into the release's Primer volumes") },
  { prefix: "data/apps-mcp/registry/", fate: drop("the apps platform's checkout of the instance repository it read the app registry from: the repository is the source") },
  { prefix: "data/apps-edge/", fate: drop("the tailnet sidecar's serve config and its own Tailscale state: the updater copies the state when it keeps the old app URLs (apps-node.ts); the new core's exposure makes the rest") },
  { prefix: "data/caddy/", fate: drop("legacy Caddy's ACME account, certificates and its own bookkeeping: the new core's Caddy gets its own") },
  { prefix: "data/previews/", fate: drop("the running previews and their door ports, rebuilt from the apps the new core runs") },
  { prefix: "data/modules/github/cache/", fate: drop("the legacy GitHub service's caches: feed snapshots (the new feed's first read is a baseline; its outbox of events not yet logged is empty while legacy keeps up), merges asked, heads pushed, askers, backfill and churn cursors") },
  // Design's evidence files beside its store (its importer carries the runs, not the files).
  { prefix: "data/modules/design/evidence/evidence/", fate: drop("each design run's evidence files: the stage copy carries the runs and their reports, not the files") },
  { prefix: "data/modules/security/sbom/", fate: drop("the scanner's SBOMs, made again at its next scan") },
  { prefix: "data/modules/tasks/catalog/", fate: drop("the generated agent catalog, rebuilt from the modules") },
  { prefix: "data/gateway/", fate: drop("the gateway's ledger from before the kernel: legacy merges it into kernel.db at every start, so the carried spend holds its rows") },
  { prefix: "data/kernel/local-images/", fate: drop("legacy apply's records of the service images it built: the new core builds none from them") },
  // Carried whole by the cutover verb into the adapter's own volume (updater/adapters-plan.ts), like Telegram's tdlib/ beside it.
  { prefix: "data/modules/whatsapp/whatsapp-live/wa/", fate: drop("the WhatsApp session: the cutover verb copies it into the adapter's volume") },
  // Carried whole by the cutover verb: the server manager's state folder into its service's volume (release-pins.json
  // `foreign.server-manager.legacy`: the owner's host key pins, readouts and upkeep slots), and the local code host's bare repos into
  // the core's (updater/cutover-core.ts carryLocalRepos).
  { prefix: "data/modules/server-manager/state/", fate: drop("the server manager's state, host key pins included: the cutover verb copies it into its service's volume") },
  { prefix: "data/codehost/local/", fate: drop("the local code host's repositories: the cutover verb copies each bare repository whole into the core's") },
  { prefix: "data/modules/voice/whisper/", fate: drop("the speech model's download cache") },
  { prefix: "data/modules/security/cache/", fate: drop("the vulnerability database is fetched again; its outbox of events not yet logged is empty while legacy keeps up") },
];

/**
 * Legacy queues of events not yet in the kernel's log, dropped because legacy empties them while it keeps up: each reads the queue
 * out of its file (undefined when the file is not that shape). The census counts each as owed, so `checked` stops on a queue that
 * holds any and verification fails if one was left after legacy stopped.
 */
const queue = z.array(z.unknown());
export const DRAINED: Record<string, (v: unknown) => unknown[] | undefined> = {
  "data/apps-mcp/event-outbox.json": (v) => queue.safeParse(v).data,
  "data/modules/security/cache/event-outbox.json": (v) => queue.safeParse(v).data,
  // A manual scan's own queue (`security-scanner … once`): a failed run leaves its events here until the scan runs again.
  "data/modules/security/cache/event-outbox-once.json": (v) => queue.safeParse(v).data,
  "data/modules/github/cache/feed.json": (v) => z.object({ outbox: queue }).loose().safeParse(v).data?.outbox,
};

/** Legacy record requester kinds (`records.requester.kind`); a kind not named here fails the census (Decision 6). */
export const REQUESTER_KINDS = ["run", "module", "runner", "kernel", "app"] as const;

/** Legacy event release values (`events.release`): `""` an original, `reoffer` a released copy (Task 5). */
export const EVENT_RELEASES = ["", "reoffer"] as const;

/** Legacy event-log reader names: a module subscriber (`module:<m>:<selector>`) or an event routine (`routine:<key>`). */
export const READER = /^(?:module:(?<module>[a-z0-9-]+):.+|routine:(?<routine>[a-z0-9_-]+))$/;


/**
 * Legacy `connection.tool` names that the new manifests carry under another connection or tool name. One table for both
 * namespaces that share the `connection.tool` shape: a grant (`grants.json`) and an ordinary connection write (a `conn.tool`
 * record, unwrapped by `decodeRecord`). A name neither this table nor a same-named core tool finds is dropped and listed.
 * cutover-kinds.test.ts checks every legacy write tool against it.
 */
export const TOOL_RENAMES: Record<string, string> = {
  // The bot's post moved from the legacy `slack_live` connection to the bot's own.
  "slack_live.slack_post": "slack_bot.slack_post",
  // Meetings' tools moved from the legacy `ops_mcp` service connection to the module's own.
  ...Object.fromEntries(["source_read", "source_register_drive_document", "meeting_match", "meeting_resolve", "meeting_publish", "meeting_note_correct", "source_mark_failed"].map((t) => [`ops_mcp.${t}`, `meetings.${t}`])),
  "apps.finding_verdict": "security.finding_verdict",
  "grafana.alerting_manage_routing": "mcp_grafana.alerting_manage_routing",
  "grafana.grafana_api_request": "mcp_grafana.grafana_api_request",
  "github.github_issue_link": "github_report_link.github_issue_link",
  "fleet_steward.fleet_operate": "core.fleet_operate",
};

/**
 * Legacy write kinds (`records.kind`, `<module>.<kind>`) as the core tool each stands for. A kind is a different namespace from a
 * grant's tool: it names a legacy executor op, and one kind may stand for several tools (a function picks by the record's own
 * arguments). `omit`: the fields legacy's planner added to the agent's own tool arguments (who asked, the executor's action, a
 * title for the card): the core tool does not take them. A kind that routed tools in legacy (`writes.<kind>.tools`) stands for
 * those; the kinds with no tool are named here only where the core has one tool that does the same job. Anything else is `NOT_CARRIED`.
 */
type Target = { tool: string; omit?: readonly string[]; pending?: string } | { left: string };
const has = (args: unknown, key: string): boolean => z.object({ [key]: z.string().min(1) }).safeParse(args).success;
const chat = ["action", "agent", "chat_title"] as const;
const primer = ["by", "own", "private", "repo_key", "path"] as const;
export const KIND_TOOLS: Record<string, Target | ((args: unknown) => Target)> = {
  // Legacy's executor sent upstream only the document's own fields; the rest is who published it and where it is filed.
  "primer.publish": (a) => (has(a, "documentId") ? { tool: "primer.primer_add_version", omit: [...primer, "title", "description"] } : { tool: "primer.primer_create_document", omit: primer }),
  // A reply carries a body; resolving a thread has none (legacy's executor chose the upstream tool the same way).
  "primer.reply": (a) => ({ tool: has(a, "body") ? "primer.primer_reply_to_thread" : "primer.primer_resolve_thread", omit: ["document_id"] }),
  // A stateful app is deployed by its own reviewed tool, which no legacy agent was granted: that deploy is asked for again.
  "apps-platform.deploy": (a) => (z.object({ stateful: z.literal(true) }).safeParse(a).success ? { left: "a stateful deploy needs the reviewed tool apps.app_deploy_stateful, which was not granted: grant it and ask for the deploy again" } : { tool: "apps.app_deploy", omit: ["stateful"] }),
  "apps-platform.restart": { tool: "apps.app_restart" },
  "apps-platform.rollback": { tool: "apps.app_rollback" },
  "apps-platform.api_write": { tool: "apps.app_api", omit: ["caller"] },
  "hubspot.crm_write": { tool: "hubspot.manage_crm_objects" },
  "slack.post": { tool: "slack_bot.slack_post", omit: ["agent", "by_record"] },
  "slack.memory": { left: "Slack channel binding and its notes are gone (owner decision, 12-10)" },
  ...Object.fromEntries(Object.entries({ send: "send", reply: "reply", react: "react", forward: "forward", edit: "edit_own", delete: "delete_own", delete_incoming: "delete_incoming", block: "block_user" }).map(([k, t]): [string, Target] => [`telegram.${k}`, { tool: `telegram_account.telegram_${t}`, omit: chat }])),
  ...Object.fromEntries(Object.entries({ send: "send", reply: "reply", react: "react", forward: "forward", edit: "edit_own", delete: "delete_own" }).map(([k, t]): [string, Target] => [`whatsapp.${k}`, { tool: `whatsapp_account.whatsapp_${t}`, omit: [...chat, "source_text"] }])),
  "github.create_repo": { tool: "github.repo_create" },
  "codehost-local.create_repo": { tool: "codehost_local.repo_create" },
  // The Steward's fleet operation (the ops the core keeps; any other op is refused at prepare and listed).
  "kernel.fleet_op": { tool: "core.fleet_operate", pending: "a fleet operation is filed by the settler's own run in the new core, never resumed from a record: ask the Steward for it again" },
};

/**
 * Legacy write kinds, and whole connections (`<connection>.*`), the importer deliberately does not turn into a core write, each
 * with why. A pending one is dropped with that reason told to the owner (nothing was sent); one that may have been sent is still
 * reconciled with the owner. Add a kind a legacy module declares to `KIND_TOOLS` or here, or cutover-kinds.test.ts fails.
 */
export const NOT_CARRIED: Record<string, string> = {
  // The runner's and the merge flow's writes are bound to a legacy workspace, generation or batch of PRs; the core's GitHub tools take one repository and PR.
  ...Object.fromEntries(["push", "pr", "merge", "close", "approve", "enqueue", "retarget", "retitle", "repair", "setup", "publish_module", "publish_app"].map((k) => [`github.${k}`, "it is bound to a legacy workspace or batch the new core does not read: the work files a fresh write from its task"])),
  ...Object.fromEntries(["push", "pr", "merge", "close"].map((k) => [`codehost-local.${k}`, "it is bound to a legacy workspace or batch the new core does not read: the work files a fresh write from its task"])),
  "code-review.post": "it is filed by the module's own code, which writes again from its own state",
  "code-review.reply": "it is filed by the module's own code, which writes again from its own state",
  "code-review.notice": "it is filed by the module's own code, which writes again from its own state",
  "code-review.status": "it is filed by the module's own code, which writes again from its own state",
  "apps-platform.run": "the new tool also needs the app's running generation, a reason and the task: ask for the run again",
  "intake.intake_day0": "a source's Day 0 is the sources kernel's owe in the new core: its history arrives as recovered items Intake judges",
  "intake.rule": "its arguments are the expanded rule, not the agent's tool arguments: Intake proposes the rule again while its decisions agree",
  "slack.bind": "a pairing is carried by the pairings step",
  "server-manager.patch": "a maintenance run's arguments differ in the new core: the due slot files it again",
  "server-manager.reboot": "a maintenance run's arguments differ in the new core: the due slot files it again",
  "kernel.apply": "an apply is the updater's in the new core, which moves forward only",
  "kernel.connection": "a connection's tools are settings in the new core: change them there",
  "connection.tools": "a connection's tools are settings in the new core: change them there",
  "conversation.*": "a summoned reply is posted by the core's own summons",
  // Whole legacy connections the core runs in its own loop, not as external writes.
  "paperclip_tasks.*": "the core's task tools act in its own loop, not as an external write",
  "chat_lane.*": "the core's chat acts in its own loop, not as an external write",
  "owner_channel.*": "the core sends owner notices itself",
  "sessions.*": "the Sessions module is retired (2026-12-06)",
  "fleet_steward.*": "the Steward's other tools are core tasks and settings now",
  "ops_mcp.*": "a scan or a voice note is run again, not carried",
  "server_manager.*": "a maintenance run's arguments differ in the new core: the due slot files it again",
};

/**
 * Modules whose legacy state the map names but whose `legacy_import` their port has not landed yet: the census reports each
 * such store as a named stop and the import lists it instead of failing. The cutover does not run until every one is ported.
 */
export const OWED_BY_PORT: Record<string, string> = {
};

/** The text a census stop names a module's un-imported store by. */
export const importStop = (module: string): string => `legacy_import:${module}${OWED_BY_PORT[module] ? `: owed by ${OWED_BY_PORT[module]}` : ""}`;

/**
 * The reasons a row-for-row import step (identity, agents, tasks, events, routing, readers, scopes, warehouse) may drop a
 * legacy row. Each is a decision; verification fails any other, so a new reason is reviewed here first.
 */
// no_consumer: a reader no subscription of the new core reads; module_off: a scope whose source's module is not loaded.
export const DROP_REASONS: readonly string[] = ["archived company", "not carried", "backfill", "outside approved scope", "no_table", "no_consumer", "module_off"];

/** The modules a legacy store's tables go to: per module the tables it owns, or `all` for a store a module owns whole. */
export function moduleOwners(store: string): { module: string; tables: string[] | "all" }[] {
  const tables = STORES[store];
  if (tables) {
    const by = new Map<string, string[]>();
    for (const [table, fate] of Object.entries(tables)) if (fate.fate === "module") by.set(fate.module, [...(by.get(fate.module) ?? []), table]);
    return [...by].map(([module, t]) => ({ module, tables: t }));
  }
  const json = JSON_STATE[store];
  if (json) return json.fate === "module" ? [{ module: json.module, tables: "all" }] : [];
  const whole = STORE_PREFIXES.find((p) => store.startsWith(p.prefix))?.fate;
  return whole?.fate === "module" ? [{ module: whole.module, tables: "all" }] : [];
}

/** Whether a module's declared legacy files cover a store: the exact path, or a directory entry (`dir/`) for stores named by the install. */
export const declares = (files: readonly string[] | undefined, store: string): boolean => (files ?? []).some((f) => f === store || (f.endsWith("/") && store.startsWith(f)));

/** The three tables a legacy write record is mapped by (decide.ts mappedKind). */
export const WRITE_MAPS = { kinds: KIND_TOOLS, renames: TOOL_RENAMES, left: NOT_CARRIED };
