// Settings > Connections: what the board's /api/settings/connections rows mean for the owner (status, why, what to do).
// Pure, so it is tested without a browser (test/connections-status.test.ts).
import { clockOpts } from "./time-format.js";

export interface Probe {
  ok: boolean;
  status?: number;
  state?: string;
  detail?: string;
  channels?: Record<string, boolean>;
  checkedAt: string;
  lastOkAt?: string;
}
/** One row a module's sign-in reports about itself (GitHub: what works, what an org blocks, the rate limit); rendered as given. */
interface SignInLine {
  label: string;
  value: string;
  /** An ISO instant shown after `value` in the viewer's local time (GitHub: when the rate limit resets). */
  time?: string;
  state: "ok" | "warn" | "error";
  /** A suggestion's words, shown under the row; with its action, gone once dismissed (`dismiss`, the key the board keeps). */
  hint?: string;
  dismiss?: string;
  /**
   * The one fix: a link (the vendor's https page, or a board path `#/...`), a page on the kernel's admin listener (`admin`,
   * a path), or Reconnect (the sign-in's Connect).
   */
  action?: { label: string; href?: string; admin?: string; reconnect?: true };
}
export interface SignIn {
  /** The board.signins id (the module's name): the paths /<id>/connect and the sign-in routes. */
  id?: string;
  state: string;
  /** The signed-in account, when the sign-in knows it. */
  login?: string;
  lines?: SignInLine[];
  configured: boolean;
  since: string;
  detail?: string;
  /** Connect offers a choice of scopes: the picker comes first, and a Reconnect reads "Change access". */
  offer?: boolean;
  /** A first connect opens the picker too: its recommended set includes a scope that changes things, so the owner can untick it. */
  firstPick?: boolean;
  /** A device sign-in (a code typed on the vendor's page): Connect opens its dialog, never a tab. */
  mode?: "device" | "qr";
  /** Its service can revoke the sign-in at the vendor: the connection's dialog offers Disconnect. */
  disconnect?: true;
  /** Several accounts behind the sign-in (Slack workspaces): each reconnects, and disconnects when it says so. */
  accounts?: { id: string; label: string; detail?: string; scope?: string; state: "ok" | "expired" | "unknown"; primary?: boolean; note?: string; disconnect?: boolean }[];
  /** An app made for an account that isn't connected yet (waiting on an admin): Connect again signs in with it. */
  staged?: { client_id: string };
  /** Not set up yet: the per-install values Connect asks for first. */
  fields?: { secret: string; label: string; pattern: string; help?: string }[];
  /** One app for the whole instance (Slack, slack_events: http): the Add-a-workspace path is not offered. */
  hosted?: boolean;
}
interface GoogleState {
  accounts: { email: string; primary: boolean; state: string; since: string; detail?: string; missing?: string[] }[];
  error?: string;
  /** Whether a Google app (OAuth client) is set up; false sends the owner to its setup. */
  client?: boolean;
  /** Whether the client is a Web application (its sign-in returns to the board's own callback) rather than a Desktop one (pasted back). */
  web?: boolean;
  /** Per account, how the client it signed in with returns: the board's callback, or the loopback page pasted back. */
  clients?: Record<string, "callback" | "loopback">;
}
export interface ConnectionRow {
  name: string;
  module: string;
  kind: "connection" | "service";
  transport: string;
  tools: { read: number; write: number };
  grants: { agent: string; name: string; access: "read" | "write"; tools: number }[];
  setup: string | null;
  probe: Probe | null;
  signIn: SignIn | null;
  google?: GoogleState | null;
}
export interface SourceRow {
  name: string;
  lastOk: string | null;
  failing: boolean;
  stale: boolean;
}
export interface ConnectionsData {
  compiled: boolean;
  connections: ConnectionRow[];
  sources: SourceRow[];
  sourcesError: boolean;
}

export type Status = "connected" | "not_connected" | "not_configured" | "signed_out" | "error" | "unknown" | "builtin";
export const STATUS_LABEL: Record<Status, string> = { connected: "Connected", not_connected: "Not connected yet", not_configured: "Not connected", signed_out: "Signed out", error: "Error", unknown: "Unknown", builtin: "Built in" };

export interface Verdict {
  status: Status;
  reason: string;
  /** A button the board can act on: Connect / Reconnect (a sign-in the board starts). */
  action?: { label: string; href: string };
  /** Why the button isn't offered here (sign-ins return to the host's loopback address). */
  hint?: string;
  /** The sign-in the board's banner asks for: Connect when never connected, Reconnect when it worked and stopped. Unset where nothing is owed (connected, needs no sign-in, optional extra access, no sign-in to start). */
  connect?: "Connect" | "Reconnect";
}

/** What a built-in connection is for, in the owner's words (it runs inside each agent run: nothing to check). */
const BUILT_IN: Record<string, string> = { paperclip_tasks: "How agents read and update their tasks, delegate, and ask for approvals." };

const NAMES: Record<string, string> = { google_workspace: "Google", ops_mcp: "Meetings and notes", telegram: "Telegram", slack_live: "Slack: Aiden's bot", chat_lane: "Fast chat lane", paperclip_tasks: "Tasks bridge", apps: "Apps and warehouse", glean: "Glean", jira: "Jira", primer: "Primer", slack: "Slack: read as you", github: "GitHub", grafana: "Grafana", clickhouse: "ClickHouse" };
export const displayName = (name: string) => NAMES[name] ?? name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

// `slack` is the owner's own user sign-in (the setup flow's "Read Slack as you"), not Aiden's bot channel (`slack_live`).
// A bare "Not connected yet" made a working bot's DMs read as Slack itself being broken. The tile clamps its reason to two
// lines (ui.css .ui-tile-desc), so the bot distinction comes first and the generic lead is left to the status label.
const NOT_CONNECTED: Record<string, string> = {
  slack: "Aiden's bot is a separate connection, so its DMs to you don't depend on this sign-in; this one lets agents read Slack as you.",
};
const notConnectedReason = (name: string, reason: string) =>
  NOT_CONNECTED[name] ? [NOT_CONNECTED[name], reason === "Not connected yet." ? null : reason].filter(Boolean).join(" ") : reason;

/** What each missing Google scope lets agents do, for the reconnect line (the free/busy scope has its own line). */
const MISSING_SCOPE_WORDS: Record<string, string> = { "calendar.events": "change your calendar", "gmail.modify": "send email", "drive.file": "write Docs", documents: "write Docs", spreadsheets: "write Sheets", presentations: "write Slides" };
const day = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", ...clockOpts() });

/**
 * One row's status. `canConnect`: this browser can start that sign-in (at the board's https address, or on the host's
 * loopback address; the board says which, per sign-in kind).
 */
export function connectionStatus(row: ConnectionRow, canConnect: { signIn: boolean }): Verdict {
  const connect = (label: string, href: string, can = true): Pick<Verdict, "action"> => (can ? { action: { label, href } } : {});
  // A connected sign-in the owner can run again: Reconnect, or Change access where its service offers scopes (the picker first).
  // A device or QR sign-in is a setup of its own (`DeviceSignIn` shows its code): it keeps today's behaviour, so no action here.
  // This is the entry point alone: `connect` stays unset, so the banner (connectRows) never asks for a working sign-in.
  const again = (s: SignIn): Pick<Verdict, "action"> =>
    s.mode === "device" || s.mode === "qr" ? {} : connect(s.offer ? "Change access" : "Reconnect", `/${s.id ?? row.name}/connect`, canConnect.signIn);

  // Google: each account's own sign-in comes first; the service's health after.
  if (row.google) {
    const g = row.google;
    // No Google app yet (one per Workspace): setting one up comes first; Connect would fail without a client.
    if (!g.accounts.length && g.client === false) return { status: "not_configured", reason: "Google needs an app first: one per Workspace." };
    if (!g.accounts.length) return { status: "signed_out", reason: g.error ? `No Google account connected (${g.error}).` : "No Google account connected.", connect: "Connect", ...connect("Connect Google", "/google/connect") };
    const expired = g.accounts.filter((a) => a.state === "expired" || a.state === "error");
    if (expired.length) return { status: "signed_out", reason: `${expired.map((a) => a.email).join(", ")} stopped working (since ${day(expired[0]!.since)}).`, connect: "Reconnect", ...connect("Reconnect", `/google/connect?account=${encodeURIComponent(expired[0]!.email)}`) };
    // Connected before some Google writes: reads work; one reconnect grants what the account's missing scopes name.
    const short = g.accounts.filter((a) => a.missing?.length);
    if (short.length) {
      const [a] = short;
      const only = a!.missing!.every((m) => m === "calendar.events.freebusy");
      return { status: "signed_out", reason: only ? `${a!.email}: reconnect to see colleagues' calendars (scheduling uses their free/busy).` : `${a!.email} needs new access: reconnect once so agents can ${[...new Set(a!.missing!.map((m) => MISSING_SCOPE_WORDS[m]).filter(Boolean))].join(", ")} as you (each change reviewed first).`, ...connect("Reconnect", `/google/connect?account=${encodeURIComponent(a!.email)}`) };
    }
  }

  // A sign-in through an MCP proxy (Glean, Jira, Grafana, ClickHouse): its Connect asks for any per-install value first (its
  // `fields`); one without fields that isn't set up has a setup flow to make its client first. State "none": this connection
  // signs in to nothing (Grafana with grafana_source: local), so only its health counts.
  const s = row.signIn;
  // A device or QR sign-in is a setup of its own: never a banner, and no Reconnect route made up for it (the device dialog does it).
  // State "none" signs in to nothing (local Grafana's Viewer token): a refused token is fixed where it lives, not by a sign-in.
  const noBanner = s?.mode === "device" || s?.mode === "qr" || s?.state === "none";
  if (s && !s.configured) return s.fields?.length ? { status: "not_connected", reason: notConnectedReason(row.name, "Not connected yet."), connect: "Connect", ...connect("Connect", `/${s.id ?? row.name}/connect`, canConnect.signIn) } : { status: "not_configured", reason: notConnectedReason(row.name, s.detail ?? "Not set up yet.") };
  if (s?.state === "missing") return { status: "not_connected", reason: notConnectedReason(row.name, "Not connected yet."), connect: "Connect", ...connect("Connect", `/${s.id ?? row.name}/connect`, canConnect.signIn) };
  if (s?.state === "expired") return { status: "signed_out", reason: `Sign-in stopped working (since ${day(s.since)})${s.detail ? `: ${s.detail}` : "."}`, connect: "Reconnect", ...connect("Reconnect", `/${s.id ?? row.name}/connect`, canConnect.signIn) };

  const p = row.probe;
  if (!p) {
    if (row.kind === "service")
      return s?.state === "ok"
        ? { status: "connected", reason: "Signed in.", ...again(s) }
        : s?.state === "none"
          ? { status: "connected", reason: "Needs no sign-in." }
          : { status: "unknown", reason: s ? "Its sign-in hasn't been checked yet." : "The board can't ask this service." };
    return row.transport === "built in" ? { status: "builtin", reason: BUILT_IN[row.name] ?? "Part of every agent run." } : { status: "unknown", reason: "Not checked yet." };
  }
  if (p.ok) return { status: "connected", reason: p.detail ? `Answering; it notes: ${p.detail}` : "Answering its health check.", ...(s?.state === "ok" ? again(s) : {}) };
  const detail = p.detail ?? (p.status ? `health check answered HTTP ${p.status}` : "health check failed");
  if (/not set|not configured|no token|missing/i.test(detail) && !/sign/i.test(detail)) return { status: "not_configured", reason: detail };
  if (p.state === "missing" || p.state === "expired" || /sign.?in|unauthori[sz]ed|expired|401/i.test(detail)) {
    // A probe that worked once and now fails as a sign-in is a lapse, but only a row with a browser sign-in gets its Reconnect:
    // github_official's probe fails with GitHub's sign-in, which is the shared `github` one (s.id), never a made-up
    // /github_official/connect; a row with no sign-in at all has nothing to reconnect.
    const lapse = Boolean(p.lastOkAt) && !noBanner && Boolean(s);
    return { status: "signed_out", reason: detail, ...(lapse ? { connect: "Reconnect" as const, ...connect("Reconnect", `/${s!.id ?? row.name}/connect`, canConnect.signIn) } : {}) };
  }
  return { status: "error", reason: detail.replace(/^unreachable: /, "Unreachable: ") };
}

export function sourceStatus(s: SourceRow): Verdict {
  const last = s.lastOk ? `last good pass ${day(s.lastOk)}` : "no good pass yet";
  if (s.stale) return { status: "error", reason: `${s.failing ? "Its latest pass failed; " : "Behind: "}${last}.` };
  if (s.failing) return { status: "connected", reason: `Its latest pass failed, but it is recent: ${last}.` };
  return { status: "connected", reason: `Up to date: ${last}.` };
}

/** Whether anything on the Connections page needs the owner (the gear's dot). */
export const needsAttention = (d: ConnectionsData, can: { signIn: boolean }) =>
  d.connections.some((r) => ["signed_out", "error"].includes(connectionStatus(r, can).status)) || d.sources.some((s) => sourceStatus(s).status === "error");

/**
 * What the board's banner asks to reconnect: each connection that worked and stopped (the verdict's `connect` is Reconnect), by the
 * same rule Settings > Connections uses. A never-connected connection is not a lapse and stays off the banner. A device or QR
 * sign-in (Telegram, WhatsApp accounts) is a setup of its own, not a banner.
 */
export function connectRows(d: ConnectionsData, can: { signIn: boolean }): { row: ConnectionRow; verdict: Verdict }[] {
  return d.connections.map((row) => ({ row, verdict: connectionStatus(row, can) })).filter((x) => x.verdict.connect === "Reconnect" && x.row.signIn?.mode !== "device" && x.row.signIn?.mode !== "qr");
}

/**
 * The board banner's short name for a connection: its name alone, never the Settings > Connections tile title (whose `slack`
 * reads "Slack: read as you" and `slack_live` "Slack: Aiden's bot" to say what each gates). Both Slack rows are Slack, so a
 * banner naming both names it once. Anything else keeps `displayName`.
 */
const BANNER_NAMES: Record<string, string> = { slack: "Slack", slack_live: "Slack" };
export const bannerName = (name: string) => BANNER_NAMES[name] ?? displayName(name);

/** The banner's names, one per short name: two owed rows that resolve alike (slack and slack_live) are named once. */
export const dedupeNames = (names: string[]) => [...new Set(names)];
