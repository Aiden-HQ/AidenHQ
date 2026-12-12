import { afterEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { redirectOf, reportStatus, resolveRoute } from "../../src/modhost/index.ts";
import { hostWorld, probe } from "../modhost-world.ts";
import { until } from "../until.ts";
import { closeSignin, setup, tokenFile } from "../signin-world.ts";

afterEach(closeSignin);

const LOOPBACK = "http://localhost:3121";

test("the token file is written in place", async () => {
  const s = await setup({ expiresIn: 30 });
  await s.connect("sgn-dyn");
  const file = tokenFile(s.w, "sgn-dyn", "default");
  const before = statSync(file).ino;
  expect((await s.w.host.credentials.get("sgn-dyn"))?.value).toBe("at-2");
  expect(s.v.stats.refresh).toBe(1);
  expect(statSync(file).ino).toBe(before);
  expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
});

test("a device sign-in connects without a redirect", async () => {
  const s = await setup();
  const r: unknown = await (await s.post("/c/sgn-device/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-device"))?.status === "connected");
  expect((await s.w.host.credentials.get("sgn-device"))?.kind).toBe("bearer");
});

test("a shipped public client signs in by device, and a sibling connection sends that one token", async () => {
  const s = await setup();
  expect((await (await s.post("/c/sgn-borrow/auth/start", {})).json()) as unknown).toMatchObject({ code: "no_signin" });
  const r: unknown = await (await s.post("/c/sgn-public/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  // The id comes from the module's setting (its declared default here), with nothing pasted.
  expect(s.v.stats.deviceClients).toEqual(["public-client"]);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-public"))?.status === "connected");
  expect(await s.status("sgn-borrow")).toEqual({ status: "connected", problem: null });
  const own = await s.w.host.credentials.get("sgn-public");
  expect((await s.w.host.credentials.get("sgn-borrow"))?.value).toBe(own?.value);
  expect(await s.w.host.credentials.headers({ connection: "sgn-borrow", account: "default" })).toEqual({ authorization: `Bearer ${own?.value}` });
  // Signing out of the lender signs the borrower out with it.
  expect(await (await s.post("/c/sgn-public/auth/disconnect", { account: "default" })).json()).toEqual({ ok: true, revoked: true });
  expect(await s.status("sgn-borrow")).toEqual({ status: "needs_connect", problem: null });
  expect(await s.w.host.credentials.get("sgn-borrow")).toBeUndefined();
});

test("a shared sign-in's status waits for a row another report holds instead of deadlocking on the event head", async () => {
  const s = await setup();
  const ws = s.w.ws;
  let release = () => {};
  const released = new Promise<void>((r) => (release = r));
  let locked = (_pid: number) => {};
  const isLocked = new Promise<number>((r) => (locked = r));
  // Another report holds the lender's row (after the borrower in name order), then appends its own event.
  const other = s.w.core.store.tx(async (tx) => {
    const { rows } = await tx.query("select pg_backend_pid() as pid from core.connections where workspace_id = $1 and name = 'sgn-public' for update", [ws]);
    locked(Number(rows[0]?.pid));
    await released;
    await reportStatus(tx, ws, "sgn-public", { status: "problem", problem: "a racing check" });
  });
  const holder = await isLocked;
  let shared: Promise<void> | undefined;
  try {
    shared = s.w.host.credentials.setStatus("sgn-public", "connected");
    // Once the shared report waits on the lender's row, it must not hold the event head while it waits.
    await until("the shared report waits on the lender's row", async () => (await s.w.q("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [holder])).length > 0);
  } finally {
    release();
  }
  await Promise.all([other, shared]);
  expect(await s.status("sgn-borrow")).toEqual({ status: "connected", problem: null });
  expect(await s.status("sgn-public")).toEqual({ status: "connected", problem: null });
});

test("a device endpoint found only in OpenID metadata, past a catch-all page, signs in", async () => {
  const s = await setup({ openid: true });
  const r: unknown = await (await s.post("/c/sgn-device/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("device" in r) || typeof r.device !== "object" || r.device === null || !("code" in r.device) || typeof r.device.code !== "string") throw new Error(`no device code: ${JSON.stringify(r)}`);
  s.v.approve(r.device.code);
  await until("the device sign-in lands", async () => (await s.status("sgn-device"))?.status === "connected");
});

test("a declared callback path routes and is reported", async () => {
  const s = await setup();
  const status: unknown = await (await fetch(`${s.http.url}/c/sgn-glean/auth/status`, { headers: { cookie: s.cookie } })).json();
  expect(status).toMatchObject({ status: "needs_connect", signin: { id: "glean", callback_path: "/callback", via: "loopback", redirect: "http://localhost:3121/callback" } });
  const { start, back } = await s.authorize("sgn-glean");
  expect(start.searchParams.get("redirect_uri")).toBe("http://localhost:3121/callback");
  expect(back.pathname).toBe("/callback");
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-glean")).toEqual({ status: "connected", problem: null });
});

// What the owner is told when the vendor will not register the board's redirect: the redirect to allow, and a hint only when it is a refusal.
const registrationHints: { reply: string; vendor: Parameters<typeof setup>[0]; host?: string; redirect: string; has: string[]; lacks: string[] }[] = [
  { reply: "a refused registration names the redirect a vendor administrator must allow", vendor: { board: "https://127.0.0.1", refuseRegistration: "redirect_uri ... is not permitted by administrator policy" }, redirect: "https://127.0.0.1/callback", has: ["a vendor administrator must allow it"], lacks: [] },
  { reply: "a registration outage that names the redirect is not reported as a refusal", vendor: { board: "https://127.0.0.1", outageRegistration: "redirect URI validation service unavailable" }, redirect: "https://127.0.0.1/callback", has: [], lacks: ["a vendor administrator must allow it", "may be blocked by policy"] },
  { reply: "a refused registration on a *.ts.net board names the Tailscale policy hint", vendor: { board: "https://board.ts.net", refuseRegistration: "Not allowed by policy" }, host: "board.ts.net", redirect: "https://board.ts.net/callback", has: ["a *.ts.net board address may be blocked by policy"], lacks: [] },
];

test.each(registrationHints)("$reply", async ({ vendor, host, redirect, has, lacks }) => {
  const s = await setup(vendor);
  const r: unknown = host ? await s.w.core.modules?.signin.start("sgn-glean", { host }) : await (await s.post("/c/sgn-glean/auth/start", {})).json();
  if (typeof r !== "object" || r === null || !("why" in r) || typeof r.why !== "string") throw new Error(`no refusal: ${JSON.stringify(r)}`);
  expect(r).toMatchObject({ code: "vendor" });
  expect(r.why).toContain(redirect);
  for (const t of has) expect(r.why).toContain(t);
  for (const t of lacks) expect(r.why).not.toContain(t);
});

// The sign-in spike's matrix (research/2026-12-06-core-rebuild/signin-spike.md): provider variants by exposure row.
const providers: Record<string, Pick<Parameters<typeof resolveRoute>[0], "redirect" | "namedHost" | "alsoLoopback">> = {
  googleWeb: { redirect: "register", namedHost: true },
  googleDesktop: { redirect: "loopback", namedHost: true },
  register: { redirect: "register" },
  hubspot: { redirect: "preregistered", namedHost: true },
  slackSocket: { redirect: "preregistered", namedHost: true, alsoLoopback: true },
  slackHttp: { redirect: "https" },
};
const tail = new URL("https://agents.example-tail.ts.net");
const pub = new URL("https://203.0.113.7");
const cf = new URL("https://aiden.example.com");
const rows: { row: string; board?: URL; host: string; expect(p: string): ["callback" | "loopback" | "none", string?] }[] = [
  { row: "local, SSH tunnel", host: "localhost:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", LOOPBACK]) },
  { row: "local, LAN-published 3121", host: "192.168.1.20:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", LOOPBACK]) },
  { row: "tailscale on its https name", board: tail, host: tail.host, expect: (p) => (p === "googleDesktop" ? ["loopback", LOOPBACK] : ["callback", tail.origin]) },
  { row: "public on its https address", board: pub, host: pub.host, expect: (p) => (p === "googleDesktop" ? ["loopback", LOOPBACK] : ["callback", ["googleWeb", "hubspot", "slackSocket"].includes(p) ? "https://0-signin.203-0-113-7.sslip.io" : pub.origin]) },
  { row: "cloudflare or gateway", board: cf, host: cf.host, expect: (p) => (p === "googleDesktop" ? ["loopback", LOOPBACK] : ["callback", cf.origin]) },
  { row: "tailscale through the SSH tunnel", board: tail, host: "localhost:3121", expect: (p) => (p === "slackHttp" ? ["none"] : ["loopback", LOOPBACK]) },
];

test("routes match the spike's matrix", async () => {
  for (const r of rows) {
    for (const [p, input] of Object.entries(providers)) {
      const got = resolveRoute({ ...input, host: r.host, signedBefore: false, ...(r.board ? { board: r.board } : {}) });
      const [via, origin] = r.expect(p);
      expect({ row: r.row, provider: p, via: got.via, origin: got.origin }).toEqual({ row: r.row, provider: p, via, origin });
    }
  }
  // A preregistered client keeps the loopback redirect it last worked with, even on the board's https name.
  expect(resolveRoute({ redirect: "preregistered", namedHost: true, board: tail, host: tail.host, remembered: LOOPBACK, signedBefore: true })).toMatchObject({ via: "loopback", origin: LOOPBACK });
  // The owner's paste choice on LAN-published 3121 is the loopback way.
  expect(resolveRoute({ redirect: "register", host: "192.168.1.20:3121", signedBefore: false, paste: true })).toMatchObject({ via: "loopback", why: "you chose the paste way" });

  // Live: the local Google start sends the registered loopback callback, and that callback completes with no session.
  const s = await setup();
  const { start, back } = await s.authorize("sgn-google");
  expect(start.searchParams.get("redirect_uri")).toBe("http://localhost:3121/google/callback");
  expect(start.searchParams.get("client_id")).toBe("google-client");
  expect((await s.land(back)).status).toBe(200);
  expect(await s.status("sgn-google")).toEqual({ status: "connected", problem: null });
  expect((await s.w.q("select origin from core.signin_redirects where workspace_id = $1 and connection = 'sgn-google'", [s.w.ws]))[0]?.origin).toBe(LOOPBACK);
});

test("a vendor's sign-in dialect: comma scopes, opt-in groups, extra parameters, a nested user token refreshed flat", async () => {
  const s = await setup({ nested: true, expiresIn: 30 });
  const first = await s.authorize("sgn-dialect");
  expect(first.start.searchParams.get("scope")).toBe("read,more,offline_access");
  expect(first.start.searchParams.get("access_type")).toBe("offline");
  // An extra parameter never replaces one the flow sets.
  expect(first.start.searchParams.get("state")).not.toBe("forged");
  expect((await s.land(first.back)).status).toBe(200);
  // The token is inside its refresh window: Slack answers the refresh with the token at the top level, not under
  // authed_user, and the sign-in keeps serving on it.
  expect((await s.w.host.credentials.get("sgn-dialect"))?.value).toBe("at-2");
  expect(s.v.stats.refresh).toBe(1);
  expect(await s.status("sgn-dialect")).toEqual({ status: "connected", problem: null });
  const more = await s.authorize("sgn-dialect", { groups: ["write"] });
  expect(more.start.searchParams.get("scope")).toBe("read,more,post,offline_access");
});

test("a vendor that nests its user token but answers the sign-in flat still connects", async () => {
  const s = await setup({ nested: true, flatSignIn: true });
  const first = await s.authorize("sgn-dialect");
  expect((await s.land(first.back)).status).toBe(200);
  expect((await s.w.host.credentials.get("sgn-dialect"))?.value).toBe("at-1");
  expect(await s.status("sgn-dialect")).toEqual({ status: "connected", problem: null });
});

test("access() says which optional groups the saved grant already holds, read as saved", async () => {
  const s = await setup();
  const { signin, credentials } = s.w.host;
  // No grant, nothing to start the picker from.
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false });
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24), scope: "read,more,offline_access" });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, granted: { default: [] }, defaultAccount: "default", accounts: ["default"] });
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24), scope: "read,more,post,offline_access" });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, granted: { default: ["write"] }, defaultAccount: "default", accounts: ["default"] });
  // A grant that records no scopes says nothing (the recommended set stands in).
  await credentials.put("sgn-dialect", "default", { access_token: "t".repeat(24) });
  expect(await signin.access("sgn-dialect")).toEqual({ readOnly: false, defaultAccount: "default", accounts: ["default"] });
});

// The vendor's own name for an account (a GitHub login) is what the module reports with that account's credential: the account is
// the kernel's record of the call, it is the calling module's own connection, and a new sign-in clears it until it reports again.
test("account.identify records the login of the account the call is bound to, and a reconnect clears it", async () => {
  const w = await hostWorld();
  try {
    const bound = { connection: "probe-vendor", account: "a" };
    const identify = (args: unknown, at: { connection: string; account: string } | null = bound) => probe(w, [{ fn: "account.identify", args }], { ref: { bound: (at ?? undefined) as never } });
    const identity = async () => (await w.q("select identity from core.connection_accounts where workspace_id = $1 and connection = 'probe-vendor' and account = 'a'", [w.ws]))[0]?.identity;
    const hosts = async () => (await w.q("select link_hosts from core.connection_accounts where workspace_id = $1 and connection = 'probe-vendor' and account = 'a'", [w.ws]))[0]?.link_hosts;
    await w.host.credentials.put("probe-vendor", "a", { access_token: "t".repeat(24) });
    expect(await identity()).toBeNull();
    expect(await identify({ identity: "octo-owner" })).toEqual({ ok: true, value: [{ ok: { recorded: true } }] });
    expect(await identity()).toBe("octo-owner");
    // A call bound to no account, or to one that was never signed in, records nothing; neither may a name be longer than 200, or no field at all.
    expect(JSON.stringify(await identify({ identity: "x" }, null))).toContain("has none");
    expect(await identify({ identity: "x" }, { connection: "probe", account: "default" })).toEqual({ ok: true, value: [{ ok: { recorded: false } }] });
    // A call bound to another module's connection never records on it, even for an account that is signed in there.
    const foreign = [...w.host.registry.modules.values()].filter((m) => m.name !== "probe").flatMap((m) => Object.keys(m.manifest.connections ?? {}))[0];
    if (!foreign) throw new Error("the world has no other module's connection");
    await w.host.credentials.put(foreign, "a", { access_token: "t".repeat(24) });
    const mine = await identify({ identity: "intruder" }, { connection: foreign, account: "a" });
    expect(JSON.stringify(mine)).not.toContain('"recorded":true');
    expect((await w.q("select identity from core.connection_accounts where workspace_id = $1 and connection = $2 and account = 'a'", [w.ws, foreign]))[0]?.identity ?? null).toBeNull();
    expect(JSON.stringify(await identify({ identity: "x".repeat(201) }))).toContain("bad arguments for account.identify");
    expect(JSON.stringify(await identify({}))).toContain("bad arguments for account.identify");
    expect(await identity()).toBe("octo-owner");
    // The web hosts the vendor serves the account under come with their vendor ids, apart from the name; a name alone leaves them.
    expect(await hosts()).toBeNull();
    expect(await identify({ hosts: { "acme.example.com": "T012AB" } })).toEqual({ ok: true, value: [{ ok: { recorded: true } }] });
    expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
    expect(JSON.stringify(await identify({ hosts: { "not a host/": "T1" } }))).toContain("bad arguments for account.identify");
    // A change of hosts is an event the open boards read; the same report again, or a name alone, is not.
    const hostEvents = async () => (await w.q("select count(*)::int as n from events.log where workspace_id = $1 and kind = 'connection.hosts'", [w.ws]))[0]?.n;
    expect(await hostEvents()).toBe(1);
    await identify({ hosts: { "acme.example.com": "T012AB" } });
    await identify({ identity: "octo-owner" });
    expect(await hostEvents()).toBe(1);
    expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
    // A new sign-in clears the name until the module reports again; the hosts stay (the report follows each reconcile).
    await w.host.credentials.put("probe-vendor", "a", { access_token: "u".repeat(24) });
    expect(await identity()).toBeNull();
    expect(await hosts()).toEqual({ "acme.example.com": "T012AB" });
  } finally {
    await w.close();
  }
});

test("registration states its application_type, and a callback naming another issuer is refused", async () => {
  const s = await setup();
  const first = await s.authorize("sgn-dyn");
  // Opened on the loopback address: a native client.
  expect(s.v.stats.registered[0]).toMatchObject({ application_type: "native" });
  // RFC 9207: an `iss` that isn't the server the sign-in started with is a mix-up; the state is spent and nothing saved.
  const forged = new URL(first.back);
  forged.searchParams.set("iss", "https://evil.example");
  expect((await s.land(forged)).status).not.toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "needs_connect", problem: null });
  expect((await s.land(first.back)).status).not.toBe(200);
  // The issuer it did start with (a trailing slash is the same issuer) connects.
  const good = await s.authorize("sgn-dyn");
  const named = new URL(good.back);
  named.searchParams.set("iss", `${s.v.base}/`);
  expect((await s.land(named)).status).toBe(200);
  expect(await s.status("sgn-dyn")).toEqual({ status: "connected", problem: null });
});

// Slack's one consent: the user token and, in the app AidenHQ made, the bot's install. The bot rides along only on an https
// redirect (Slack refuses bot scopes on a localhost one for a PKCE app), and its token is the default account's alone.
test("an install rides along an https sign-in of the module's own app and saves its token on the default account", async () => {
  const BOT = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const s = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = BOT;
  const first = await s.authorize("sgn-install");
  expect(first.start.searchParams.get("redirect_uri")).toBe("https://127.0.0.1/sgn-install/callback");
  // The user's scopes go under `user_scope`; `scope` is the install's own (the bot's).
  expect([first.start.searchParams.get("user_scope"), first.start.searchParams.get("scope")]).toEqual(["read,offline_access", "bot:a,bot:b"]);
  expect((await s.land(first.back)).status).toBe(200);
  expect((await s.w.host.credentials.get("sgn-install"))?.value).toBe("at-1");
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // A second workspace signs in too, and never replaces the default account's bot.
  s.v.cfg.bot = `xoxb-${"2".repeat(12)}-${"b".repeat(24)}`;
  const other = await s.authorize("sgn-install", { account: "other" });
  // A second workspace asks for the user's scopes only: no admin has to approve a bot there.
  expect(other.start.searchParams.get("scope")).toBeNull();
  expect((await s.land(other.back)).status).toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // The shape is checked on a value, never on clearing one.
  expect(await s.w.host.secrets.ownerSave("sgnvendor", "bot_token", "")).toEqual({ ok: true });
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
});

test("a bot token from a tab opened before the app was replaced is never saved", async () => {
  const BOT = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const s = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = BOT;
  await s.connect("sgn-install");
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
  // The tab was opened for the old app; Create replaces the client id while it is in flight.
  const stale = await s.authorize("sgn-install");
  s.w.vault.put("secrets/sgnvendor/google_id", "google-client-2");
  s.v.cfg.bot = `xoxb-${"3".repeat(12)}-${"c".repeat(24)}`;
  expect((await s.land(stale.back)).status).not.toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBe(BOT);
});

test("no install through the localhost address, nor before the module's app is known; a rotating bot token is never saved", async () => {
  const s = await setup({ nested: true, settings: { install_app: "A0APP123" } });
  s.v.cfg.bot = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;
  const local = await s.authorize("sgn-install");
  expect(local.start.searchParams.get("redirect_uri")?.startsWith("http://localhost")).toBe(true);
  expect([local.start.searchParams.get("user_scope"), local.start.searchParams.get("scope")]).toEqual(["read,offline_access", null]);
  // A token the vendor answers anyway is not the install's: nothing asked for it, so nothing is saved.
  expect((await s.land(local.back)).status).toBe(200);
  expect(s.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
  await closeSignin();
  const t = await setup({ nested: true, board: "https://127.0.0.1" });
  expect((await t.authorize("sgn-install")).start.searchParams.get("scope")).toBeNull();
  await closeSignin();
  // Token rotation on: Slack answers an expiring `xoxe.xoxb-`, which doesn't fit the lasting bot token's shape.
  const r = await setup({ nested: true, board: "https://127.0.0.1", settings: { install_app: "A0APP123" } });
  r.v.cfg.bot = `xoxe.xoxb-1-${"a".repeat(24)}`;
  expect((await r.land((await r.authorize("sgn-install")).back)).status).toBe(200);
  expect(r.w.vault.vault.get("secrets/sgnvendor/bot_token")).toBeUndefined();
});

// The redirect a dynamic sign-in registers with the vendor, by the board's address: Primer's `loopback_only` and its reserved platform
// domain (`callback_under`). The vendor is told that one redirect and no other.
const registeredRedirects: { reply: string; connection: string; board: string; settings?: Record<string, string>; redirect: string }[] = [
  { reply: "a loopback_only sign-in registers the loopback redirect on an https board", connection: "sgn-loop", board: "https://127.0.0.1", redirect: "http://localhost:3121/loop/callback" },
  { reply: "a callback_under sign-in on a board under the domain registers only the board's https callback", connection: "sgn-plat", board: "https://acme.platform.test", settings: { plat_domain: "platform.test" }, redirect: "https://acme.platform.test/plat/callback" },
  { reply: "a callback_under sign-in on a board outside the domain registers only the loopback callback", connection: "sgn-plat", board: "https://acme.example.test", settings: { plat_domain: "platform.test" }, redirect: "http://localhost:3121/plat/callback" },
];

test.each(registeredRedirects)("$reply", async ({ connection, board, settings, redirect }) => {
  const s = await setup({ board, ...(settings ? { settings } : {}) });
  // The loopback-only row starts through the Board's own route; the platform-domain rows name the host they are served from.
  const started = connection === "sgn-loop" ? undefined : await s.w.core.modules?.signin.start(connection, { host: new URL(board).host });
  if (connection !== "sgn-loop" && (!started || !("url" in started))) throw new Error(`start failed: ${JSON.stringify(started)}`);
  const start = connection === "sgn-loop" ? (await s.authorize(connection)).start : new URL((started as { url: string }).url);
  expect(start.searchParams.get("redirect_uri")).toBe(redirect);
  expect(s.v.stats.registered).toEqual([expect.objectContaining({ redirect_uris: [redirect] })]);
  const back = new URL((await fetch(start, { redirect: "manual" })).headers.get("location") ?? "");
  if (new URL(redirect).protocol === "https:" || connection === "sgn-loop") {
    expect(back.origin + back.pathname).toBe(redirect);
    expect((await s.land(back)).status).toBe(200);
    expect(await s.status(connection)).toEqual({ status: "connected", problem: null });
  }
});

test("only a board exactly one label under the domain, on https with no port, takes its own callback", () => {
  const at = (board: string, domain = "platform.test") => redirectOf({ loopback_only: true, callback_under: "d" }, "dynamic", new URL(board), () => domain);
  expect(at("https://acme.platform.test")).toBe("register");
  expect(at("https://Acme.Platform.Test/board")).toBe("register");
  for (const board of ["https://a.b.platform.test", "https://platform.test", "https://acme.platform.test:8443", "https://acme.xplatform.test", "http://acme.platform.test"]) expect([board, at(board)]).toEqual([board, "loopback"]);
  expect(at("https://acme.platform.test", "")).toBe("loopback");
});
