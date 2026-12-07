// What derive.ts's regex scan of the legacy source cannot see. Each entry says why it is here; a path is by path under the legacy root.

/** Files whose `CREATE TABLE` names are built at run time, so the scan skips them (their tables are listed in EXTRA_STORES). */
export const DYNAMIC_OK: string[] = [];

/** Tables the source creates and a migration drops again: the scan finds the `CREATE`, so each is named here with the drop. */
export const GONE: Record<string, Record<string, string>> = {
  "data/kernel/kernel.db": { connection_waits_before_accounts: "connection-state.ts renames connection_waits to it and drops it again (:118-121)" },
  "data/modules/code-review/reviews/code-review.sqlite": { findings_v2: "engine.ts renames findings_v2 to findings (:272-278)" },
};

const HISTORICAL = "a table or store an earlier release made that today's source neither creates nor drops: an install that upgraded through that release still holds it";

/** Stores and tables the scan has no way to see. */
export const EXTRA_STORES: Record<string, { tables: string[]; why: string }> = {
  "data/kernel/auth/auth.db": {
    tables: ["user", "account", "session", "verification", "twoFactor", "oauthAccessToken", "oauthClient", "oauthClientAssertion", "oauthClientResource", "oauthConsent", "oauthRefreshToken", "oauthResource"],
    why: "Better Auth's own tables, made by getMigrations() (kernel/src/accounts.ts:16) with no CREATE TABLE in our source",
  },
  "data/kernel/kernel.db": {
    tables: ["board_routines", "caps", "channel_outbox", "lane_owner_posts", "owner_lines", "owner_secrets", "provenance", "provenance_intents", "provenance_ops", "provenance_windows", "swept"],
    why: HISTORICAL,
  },
  "data/board/board.sqlite": { tables: ["approval_batches", "approvals", "grades", "grade_resubmits"], why: HISTORICAL },
  "data/apps-mcp/apps-mcp.sqlite": { tables: ["ports"], why: HISTORICAL },
  // Made by the Grafana image itself in monitoring's `grafana` mount (modules/monitoring/module.yaml), never named in our source.
  "data/modules/monitoring/grafana/grafana.db": { tables: ["dashboard"], why: "Grafana's own database, made by its image under the monitoring module's grafana mount" },
  "data/modules/grading/grades/grades.sqlite": { tables: ["grade_resubmits"], why: HISTORICAL },
  "data/modules/code-review/reviews/code-review.sqlite": { tables: ["judges"], why: HISTORICAL },
  "data/modules/chat-lane/lane/lane.sqlite": { tables: ["kv"], why: HISTORICAL },
  "data/modules/owner-channel/notify/notify.sqlite": { tables: ["kv"], why: HISTORICAL },
  "data/modules/channel-telegram/telegram/telegram.sqlite": { tables: ["events", "notify_sent", "urgent_dms"], why: HISTORICAL },
  "data/modules/slack/slack-live/slack-live.sqlite": { tables: ["events", "notify_sent", "thread", "urgent_dms"], why: HISTORICAL },
  // The Slack bot lived in owner-channel before the Slack module: its two stores stay under that folder on an install that never moved them.
  "data/modules/owner-channel/slack-live/slack-live.sqlite": { tables: ["events", "kv", "notify_sent", "thread", "urgent_dms"], why: HISTORICAL },
  "data/modules/owner-channel/slack-live/lane.sqlite": { tables: ["lane_messages", "lane_owed", "lane_turns", "lane_wakes"], why: HISTORICAL },
  "data/modules/whatsapp/whatsapp-live/wa/session.db": {
    tables: ["whatsmeow_device"],
    why: "the `wa` binary's own session store (whatsmeow's tables, not ours): modules/whatsapp/connections/whatsapp-live/src/auth.ts:200,335",
  },
  "data/gateway/usage.db": {
    tables: ["calls", "runs", "filed", "ci_tokens"],
    why: "the gateway's old ledger, merged into kernel.db at every start while the file is there: kernel/src/gateway/lib.ts:295",
  },
};

/** JSON state the scan cannot read from `module.yaml` (a path joined at run time), with the line that writes it. */
export const EXTRA_JSON: Record<string, string> = {
  "data/modules/ship/ship/loop.json": "modules/ship/service/src/loop.ts:101",
  "data/modules/ship/ship/sweep.json": "modules/ship/service/src/loop.ts:101",
  "data/modules/ship/ship/contributor-prs.json": "modules/ship/service/src/main.ts:112",
  "data/modules/github/cache/feed.json": "modules/github/service/src/feed.ts:100",
  "data/modules/github/cache/pr-tasks.json": "modules/github/service/src/service.ts:368",
  "data/modules/github/cache/merges/merges.json": "modules/github/service/src/merges.ts:120",
  "data/modules/github/cache/askers.json": "modules/github/service/src/service.ts:1563",
  "data/modules/github/cache/held.json": "modules/github/service/src/service.ts:1576",
  "data/modules/github/cache/pushed.json": "modules/github/service/src/service.ts:351",
  "data/modules/github/cache/ship-merges.json": "modules/github/service/src/service.ts:356",
  "data/modules/github/cache/backfill.json": "modules/github/service/src/flow.ts:177",
  "data/modules/github/cache/churn.json": "modules/github/service/src/flow.ts:136",
  "data/modules/github/cache/app-approvals.json": "modules/github/service/src/approvals.ts:6",
  "data/modules/github/cache/release/release-instance.json": "modules/github/service/src/train.ts:80",
  "data/modules/security/cache/event-outbox.json": "modules/security/scanner/src/main.ts:69",
  "data/modules/security/cache/event-outbox-once.json": "modules/security/scanner/src/main.ts:69",
  "data/apps-mcp/event-outbox.json": "modules/apps-platform/apps-mcp/src/main.ts:72",
  "data/previews/doors.json": "modules/apps-platform/apps-mcp/src/main.ts (the /previews mount)",
  "data/previews/previews.json": "modules/apps-platform/apps-mcp/src/main.ts (the /previews mount)",
  "data/previews/apps.json": "kernel/src/main.ts:1194",
  "data/gate/accounts.json": "kernel/src/main.ts:1189",
  "data/kernel/provider.json": "kernel/src/main.ts:1281",
  "data/updates/state.json": "kernel/src/updates.ts:355",
  "data/bundle-state.json": "kernel/src/compile-check.ts:128",
  "data/fleet-paused.json": "scripts/fleet-pause.ts:51",
  "data/codehost/churn.json": "modules/codehost-local/src/host.ts:133 (root = data/codehost, kernel/src/main.ts:644)",
  "data/kernel/local-images/svc@input.json": "kernel/src/local-images.ts:63 (one <tag>.json record per built image)",
  "data/modules/server-manager/state/reboot-consent.json": "modules/server-manager/service/src/reboot.ts:53",
  "data/modules/server-manager/state/due-slots.json": "modules/server-manager/service/src/schedule.ts:82",
  "data/modules/server-manager/state/machines-seen.json": "modules/server-manager/service/src/schedule.ts:83",
  "data/modules/server-manager/state/status.json": "modules/server-manager/service/src/status-store.ts:21",
};
