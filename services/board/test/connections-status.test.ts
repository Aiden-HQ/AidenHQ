// Settings > Connections: a `slack` tile is the owner's own Slack sign-in, never Slack as a whole. A working bot channel
// (`slack_live`) must not read as broken because this separate sign-in is absent, so its name and reason say both.
import { describe, expect, it } from "bun:test";
import { connectionsView } from "../src/settings.js";
import { bannerName, connectionStatus, dedupeNames, displayName, connectRows, type ConnectionRow, type SignIn } from "../web/src/connections.js";

const row = (name: string, signIn: SignIn | null): ConnectionRow => ({
  name,
  module: "slack",
  kind: "connection",
  transport: "http example.test",
  tools: { read: 1, write: 1 },
  grants: [],
  setup: null,
  probe: null,
  signIn,
});

const can = { signIn: true };
const since = "2026-01-01T00:00:00.000Z";

describe("the Slack sign-in tile", () => {
  it("is named as the owner's own sign-in, distinct from Aiden's bot", () => {
    expect(displayName("slack")).toBe("Slack: read as you");
    expect(displayName("slack_live")).toBe("Slack: Aiden's bot");
  });

  it("is named Slack alone on the board's banner; another connection keeps its name", () => {
    expect(bannerName("slack")).toBe("Slack");
    expect(bannerName("slack_live")).toBe("Slack");
    expect(bannerName("jira")).toBe("Jira");
    expect(dedupeNames([bannerName("slack"), bannerName("slack_live"), bannerName("jira")])).toEqual(["Slack", "Jira"]);
    expect(dedupeNames([bannerName("slack"), bannerName("slack")])).toEqual(["Slack"]);
  });

  it("says what its absent sign-in gates, and that the bot doesn't depend on it, when it has no fields", () => {
    const v = connectionStatus(row("slack", { state: "missing", configured: true, since }), can);
    expect(v.status).toBe("not_connected");
    expect(v.reason).toMatch(/read Slack as you/i);
    expect(v.reason).toMatch(/separate connection/i);
    expect(v.reason).toMatch(/do(?:n.t| not) depend on/i);
    expect(v.action).toEqual({ label: "Connect", href: "/slack/connect" });
  });

  it("says the same when it isn't configured yet and has no fields", () => {
    const v = connectionStatus(row("slack", { state: "missing", configured: false, since }), can);
    expect(v.status).toBe("not_configured");
    expect(v.reason).toMatch(/read Slack as you/i);
    expect(v.reason).toMatch(/separate connection/i);
  });

  it("leaves another connection's not-connected reason as it was", () => {
    expect(connectionStatus(row("glean", { state: "missing", configured: true, since }), can).reason).toBe("Not connected yet.");
  });
});

describe("connectionsView: which connection a sign-in belongs to", () => {
  const mcp = { url: "http://x:1/mcp", tools: { read: ["a"] } };
  const catalog = [
    { name: "telegram", enabled: true, connections: ["telegram_account"] },
    { name: "channel-telegram", enabled: true, connections: ["telegram"] },
    { name: "slack", enabled: true, connections: ["slack", "slack_live"] },
  ] as never;
  const ok = (id: string) => ({ id, state: "ok", configured: true, since });
  const view = connectionsView({ compiled: { mcp_servers: { telegram_account: mcp, telegram: mcp, slack: mcp, slack_live: mcp } } as never, catalog, probes: {}, signIns: { telegram: ok("telegram"), slack: ok("slack") }, google: null, sources: [] });
  const of = (n: string) => view.connections.find((r) => r.name === n)!.signIn?.id ?? null;
  it("goes to the module's connection by the module's name, not to another module's connection of that name", () => {
    expect(of("telegram_account")).toBe("telegram");
    expect(of("telegram")).toBeNull();
  });
  it("stays on the connection named like its module", () => {
    expect(of("slack")).toBe("slack");
    expect(of("slack_live")).toBeNull();
  });
});

describe("connectionsView: Slack over http (hosted)", () => {
  const mcp = { url: "http://x:1/mcp", tools: { read: ["a"] } };
  const catalog = [{ name: "slack", enabled: true, connections: ["slack"] }] as never;
  const slack = (events: string) => connectionsView({ compiled: { mcp_servers: { slack: mcp }, settings: { slack_events: { value: events, set: true } } } as never, catalog, probes: {}, signIns: { slack: { id: "slack", state: "ok", configured: true, since } as never }, google: null, sources: [] }).connections[0]!.signIn;
  it("marks the one hosted app, which hides Add a Slack workspace; Socket Mode keeps it", () => {
    expect(slack("http")?.hosted).toBe(true);
    expect(slack("socket")?.hosted).toBeUndefined();
  });
});

describe("the Google reconnect line", () => {
  it("names the permissions the account lacks, not a fixed list", () => {
    const google = { client: true, accounts: [{ email: "me@work.com", primary: true, state: "ok", since, missing: ["documents", "drive.file", "presentations", "calendar.events.freebusy"] }] };
    const v = connectionStatus({ ...row("google_workspace", null), google } as never, can);
    expect(v.reason).toContain("write Docs, write Slides as you");
    expect(v.reason).not.toContain("send email");
  });
});

describe("the reconnect banner's rule", () => {
  const rows = (...r: ConnectionRow[]) => connectRows({ compiled: true, connections: r, sources: [], sourcesError: false }, can).map((x) => x.row.name);
  it("banners only one that worked and stopped: never connected is not a lapse", () => {
    expect(rows(row("glean", { state: "expired", configured: true, since }), row("jira", { state: "missing", configured: true, since }), row("slack", { state: "ok", configured: true, since }), row("grafana", { state: "none", configured: true, since }))).toEqual(["glean"]);
    expect(rows(row("glean", { state: "missing", configured: true, since }))).toEqual([]);
    expect(rows(row("glean", { state: "missing", configured: false, since }))).toEqual([]);
    expect(rows(row("whatsapp", { state: "missing", configured: true, since, mode: "qr" }))).toEqual([]);
    expect(rows(row("telegram", { state: "expired", configured: true, since, mode: "device" }))).toEqual([]);
  });
  it("says Connect on the tile for one never connected, but Reconnect for one that stopped", () => {
    expect(connectionStatus(row("jira", { state: "missing", configured: true, since }), can).connect).toBe("Connect");
    expect(connectionStatus(row("jira", { state: "expired", configured: true, since }), can).connect).toBe("Reconnect");
  });
  it("a connected sign-in carries Reconnect as its action, Change access where the service offers scopes, never a banner prompt", () => {
    const ok = { ...row("lightdash", { state: "ok", configured: true, since }), probe: { ok: true, checkedAt: since } };
    expect(connectionStatus(ok, can)).toMatchObject({ status: "connected", action: { label: "Reconnect", href: "/lightdash/connect" } });
    expect(connectionStatus(ok, can).connect).toBeUndefined();
    expect(connectionStatus({ ...ok, signIn: { ...ok.signIn!, offer: true } }, can)).toMatchObject({ status: "connected", action: { label: "Change access", href: "/lightdash/connect" } });
    expect(connectionStatus(row("lightdash", { state: "expired", configured: true, since }), can).action).toEqual({ label: "Reconnect", href: "/lightdash/connect" });
    expect(connectionStatus(ok, { signIn: false }).action).toBeUndefined();
    expect(connectionStatus(row("lightdash", { state: "missing", configured: true, since }), can)).toMatchObject({ status: "not_connected", action: { label: "Connect" }, connect: "Connect" });
    expect(connectionStatus({ ...ok, signIn: { ...ok.signIn!, mode: "device" } }, can).action).toBeUndefined();
    expect(connectionStatus({ ...ok, signIn: { ...ok.signIn!, mode: "qr", offer: true } }, can).action).toBeUndefined();
    expect(connectionStatus(ok, can).reason).toBe("Answering its health check.");
  });
  it("connectRows still returns nothing for a connected sign-in: its Reconnect is not a banner", () => {
    const ok = { ...row("lightdash", { state: "ok", configured: true, since, offer: true }), probe: { ok: true, checkedAt: since } };
    expect(connectionStatus(ok, can).action).toEqual({ label: "Change access", href: "/lightdash/connect" });
    expect(connectRows({ compiled: true, connections: [ok], sources: [], sourcesError: false }, can)).toEqual([]);
  });
  it("never makes up a route for a probe failure on a row with no sign-in of its own (github_official shares GitHub's)", () => {
    const shared = (signIn: SignIn | null) => ({ ...row("github_official", signIn), module: "github", probe: { ok: false, state: "expired", detail: "Sign-in expired", checkedAt: since, lastOkAt: since } });
    const none = connectionStatus(shared(null), can);
    expect(none).toMatchObject({ status: "signed_out" });
    expect(none.connect).toBeUndefined();
    expect(none.action).toBeUndefined();
    expect(rows(shared(null))).toEqual([]);
    // With GitHub's device sign-in, the device exclusion holds: no banner and no action, never /github_official/connect.
    const github = connectionStatus(shared({ id: "github", state: "ok", configured: true, since, mode: "device" }), can);
    expect(github.connect).toBeUndefined();
    expect(github.action).toBeUndefined();
    expect(rows(shared({ id: "github", state: "ok", configured: true, since, mode: "device" }))).toEqual([]);
    // A redirect sign-in shared by a module's connections reconnects through the sign-in's own route.
    const sharedRedirect = shared({ id: "github", state: "ok", configured: true, since });
    expect(connectionStatus(sharedRedirect, can)).toMatchObject({ status: "signed_out", connect: "Reconnect", action: { label: "Reconnect", href: "/github/connect" } });
  });
  it("never asks a sign-in to nothing (local Grafana's Viewer token) to reconnect: its refused token is fixed where it lives", () => {
    const local = { ...row("grafana", { state: "none", configured: true, since }), probe: { ok: false, status: 401, detail: "health check answered HTTP 401", checkedAt: since, lastOkAt: since } };
    const v = connectionStatus(local, can);
    expect(v).toMatchObject({ status: "signed_out" });
    expect(v.connect).toBeUndefined();
    expect(v.action).toBeUndefined();
    expect(rows(local)).toEqual([]);
  });
  it("banners a probe that failed as a sign-in only when it worked before", () => {
    const probe = (lastOkAt?: string) => ({ ...row("lightdash", { state: "ok", configured: true, since }), probe: { ok: false, state: "expired", detail: "sign-in expired", checkedAt: since, lastOkAt } });
    const worked = connectionStatus(probe("2026-01-01T00:00:00.000Z"), can);
    expect(worked).toMatchObject({ status: "signed_out", connect: "Reconnect" });
    expect(connectRows({ compiled: true, connections: [probe("2026-01-01T00:00:00.000Z")], sources: [], sourcesError: false }, can).map((x) => x.row.name)).toEqual(["lightdash"]);
    const never = connectionStatus(probe(), can);
    expect(never).toMatchObject({ status: "signed_out" });
    expect(never.connect).toBeUndefined();
    expect(connectRows({ compiled: true, connections: [probe()], sources: [], sourcesError: false }, can)).toEqual([]);
  });
  it("asks Google to reconnect for a stopped account, never for no account or extra access", () => {
    const google = (accounts: { email: string; primary: boolean; state: string; since: string }[]) => ({ ...row("google_workspace", null), google: { accounts, client: true } });
    expect(rows(google([]))).toEqual([]);
    expect(rows(google([{ email: "a@x.test", primary: true, state: "ok", since }]))).toEqual([]);
    expect(rows(google([{ email: "a@x.test", primary: true, state: "expired", since }]))).toEqual(["google_workspace"]);
  });
});

describe("connectionsView: a source's stale dot uses the detector's allowance", () => {
  const stale = (source: string, minsAgo: number, failing: boolean) => connectionsView({
    compiled: null,
    catalog: [],
    probes: {},
    signIns: {},
    google: null,
    sources: [{ source, last_ok: new Date(Date.now() - minsAgo * 60_000).toISOString(), failing }],
  }).sources[0]!.stale;

  it("holds a failing source until 30 minutes, then raises it", () => {
    expect(stale("docs", 29, true)).toBe(false);
    expect(stale("docs", 31, true)).toBe(true);
  });

  it("keeps slack's one-hour failing allowance", () => {
    expect(stale("slack", 45, true)).toBe(false);
    expect(stale("slack", 61, true)).toBe(true);
  });

  it("marks github_feed stale after 15 minutes, not the default hour", () => {
    expect(stale("github_feed", 14, false)).toBe(false);
    expect(stale("github_feed", 16, false)).toBe(true);
  });

  it("gives security the daily allowance", () => {
    expect(stale("security", 25 * 60, false)).toBe(false);
    expect(stale("security", 27 * 60, false)).toBe(true);
  });
});
