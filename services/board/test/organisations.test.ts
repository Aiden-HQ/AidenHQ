// Organisations (services/board/src/organisations.ts): the catalog's public client values, written through the owner's own
// secrets. A saved Slack app is the owner's own until an explicit "Use <org>'s app" choice; every Client ID is checked with
// Slack before it is saved, and an invalid one is refused with Slack's error.
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { organisationRoutes } from "../src/organisations.js";
import { McpAuth } from "../src/mcpauth.js";
import { createKernelAuth } from "../src/kernel-auth.js";
import { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";
import { BOARD_KEY, fakeKernel, type FakeAccount } from "./kernel.js";

const CATALOG = "301802573169.12659948265169";
// The Client ID Slack's sign-in reports for the app in place (the proxy's /auth/status); the tests move it.
let liveClient: string | undefined;
const organisations = [{ id: "polygon", name: "Polygon Labs", domains: ["polygon.technology"], clients: [{ module: "slack", secret: "slack_client_id", value: CATALOG }, { module: "chat", secret: "chat_client_id", value: "1234.5678" }] }];
// Slack's answer for the catalog's Client ID: bad_client_secret means the ID exists (the dummy secret is what failed).
let slack: { ok: boolean; error: string } = { ok: false, error: "bad_client_secret" };
const slackCalls: string[] = [];
// Slack's own answer: an unknown client id is invalid_client_id, a real one fails on the dummy secret.
const slackCheck = (async (id: string) => {
  slackCalls.push(id);
  return id === "999999999999.999999999999" ? { ok: false as const, error: "invalid_client_id" } : { ok: true as const };
}) as never;

describe("an organisation's app", () => {
  const store = new Store(":memory:");
  let app: ReturnType<typeof createApp>;
  let port = 0;
  let kernel: Awaited<ReturnType<typeof fakeKernel>>;
  let slackAuth: McpAuth;
  beforeAll(async () => {
    kernel = await fakeKernel();
    const accounts = createKernelAuth({ kernel: { url: kernel.url, token: BOARD_KEY }, adminUrl: "http://localhost:3120" });
    const paperclip = new Paperclip("http://paperclip", "00000000-0000-4000-8000-000000000001", "k", (async () => new Response("[]")) as unknown as typeof fetch);
    // The Slack sign-in as the proxy answers it: the app in place for the primary workspace, by its Client ID.
    slackAuth = new McpAuth("Slack", "http://slack-mcp", "t", undefined, (async (u: string | URL) => {
      const path = new URL(String(u)).pathname;
      return path === "/auth/status"
        ? Response.json({ state: liveClient ? "ok" : "missing", configured: Boolean(liveClient), since: "2026-12-05T00:00:00Z", ...(liveClient ? { client_id: liveClient } : {}) })
        : Response.json({}, { status: 404 });
    }) as typeof fetch);
    app = createApp({ paperclip, store, records: fakeRecords(), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", accounts, allowedHosts: ["localhost:3121"], mode: "lan", lan: { url: "https://aiden.example.com" }, organisations, signIns: [{ id: "slack", label: "Slack", connect: "/slack/connect", callback: "/slack/callback", redirect: "preregistered" as const, missing: "m", stopped: "s", fields: [], auth: slackAuth }], setupFlows: { flows: [{ module: "slack", order: 1, title: "Slack", why: "w", effort: "e", steps: "s", secrets: ["slack_client_id"], fields: [{ secret: "slack_client_id", label: "Client ID", pattern: "^[0-9]+\\.[0-9]+$" }], signin: "slack" }], checkClientId: slackCheck } });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => {
    store.close();
    app.close();
    kernel.close();
  });
  const who: FakeAccount = { id: "u-1", email: "sam@polygon.technology", name: "Sam", role: "admin", owner: true };
  function as(account: FakeAccount) {
    let cookie = "";
    return (method: string, path: string, body?: unknown) =>
      new Promise<{ status: number; json: any }>((resolve, reject) => {
        cookie ||= `aidenhq-board=${kernel.session(account)}`;
        const headers: Record<string, string> = { host: "localhost:3121", cookie, ...(method !== "GET" ? { "content-type": "application/json", "x-aidenhq-board": "1", origin: "http://localhost:3121" } : {}) };
        const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined }));
        });
        req.on("error", reject);
        req.end(body === undefined ? (method === "GET" ? undefined : "{}") : JSON.stringify(body));
      });
  }
  const owner = as(who);
  // The owner's own Slack app, saved as a paste would (the same board route, with Slack's check standing in).
  const savedOwn = (value: string) => owner("POST", "/api/setup-flows/slack/secret", { secret: "slack_client_id", value });
  const saves = (module: string) => kernel.calls.filter((c) => c.path === "/v1/accounts/save_secret" && c.body.module === module);

  it("keeps an owner's own Slack app when the organisation is applied as a whole", async () => {
    await savedOwn("111222333.444555666");
    store.delMeta("organisation_client:slack");
    const before = saves("slack").length;
    // A whole-organisation apply (onboarding, Settings) never replaces a saved Slack app: it says to make the explicit choice.
    const r = await owner("POST", "/api/organisations/polygon/apply", {});
    expect(r.status).toBe(409);
    expect(r.json.error).toContain("Use Polygon Labs's app");
    expect(saves("slack")).toHaveLength(before);
    expect(saves("chat")).toHaveLength(0);
  });

  it("refuses a module's apply over an own app without the explicit choice", async () => {
    // The whole-organisation apply above left the own app in place; a module's own apply (the setup page's picker) still needs
    // the explicit press to replace it.
    await savedOwn("111222333.444555666");
    store.delMeta("organisation_client:slack");
    const before = saves("slack").length;
    const r = await owner("POST", "/api/organisations/polygon/apply", { module: "slack" });
    expect(r.status).toBe(409);
    expect(r.json.error).toContain("Use Polygon Labs's app");
    expect(saves("slack")).toHaveLength(before);
  });

  it("the explicit choice replaces it, after Slack checks the Client ID", async () => {
    slackCalls.length = 0;
    const r = await owner("POST", "/api/organisations/polygon/apply", { module: "slack", explicit: true });
    expect(r.json).toMatchObject({ ok: true, results: [{ module: "slack", ok: true }] });
    expect(slackCalls).toEqual([CATALOG]);
    expect(saves("slack").at(-1)!.body.value).toBe(CATALOG);
    expect(store.meta("organisation_client:slack")).toBe("polygon");
  });

  it("checks Slack before writing any other module's client", async () => {
    store.delMeta("organisation_client:slack");
    const before = saves("chat").length;
    // An organisation whose catalog value Slack doesn't have: refused as Slack says, and no earlier client in the catalog is
    // written (the check runs before the loop, not in the middle of it).
    (organisations[0]!.clients.find((c) => c.secret === "slack_client_id") as { value: string }).value = "999999999999.999999999999";
    const r = await owner("POST", "/api/organisations/polygon/apply", { module: "slack", explicit: true });
    (organisations[0]!.clients.find((c) => c.secret === "slack_client_id") as { value: string }).value = CATALOG;
    expect(r.json.results).toEqual([{ module: "slack", secret: "slack_client_id", ok: false, error: "invalid_client_id" }]);
    expect(saves("chat")).toHaveLength(before);
  });

  it("marks an older upgrade's Slack client as the organisation's only when Slack says it is", async () => {
    // Before per-module markers the chosen organisation was the only way a Slack client was set. The upgrade must still
    // recognise that install, or the advanced page would offer a separate bot app for the organisation's sign-in.
    store.delMeta("organisation_client:slack");
    store.delMeta("organisation_client_backfilled");
    store.delMeta("organisation_client_slack_backfilled");
    store.delMeta("organisation_client_slack_checked");
    store.setMeta("organisation", "polygon");
    liveClient = CATALOG;
    slackAuth.forget();
    const r = await owner("GET", "/api/organisations");
    expect(r.status).toBe(200);
    expect(r.json.applied.slack).toBe("polygon");
  });

  it("backfills a non-Slack module at start, and never holds a page on a Slack read that doesn't answer", async () => {
    // The non-Slack markers are the start's work, not a page's: an upgraded install reads them before any settings page opens.
    store.delMeta("organisation_client_backfilled");
    store.delMeta("organisation_client:chat");
    store.delMeta("organisation_client:slack");
    store.delMeta("organisation_client_slack_backfilled");
    store.delMeta("organisation_client_slack_checked");
    store.setMeta("organisation", "polygon");
    const routes = organisationRoutes({ orgs: organisations, accounts: {} as never, store, savedClientId: () => new Promise(() => {}) });
    expect(store.meta("organisation_client:chat")).toBe("polygon");
    const began = Date.now();
    const r = await routes[0]!.handle([] as never, undefined, { ready: true, account: { role: "admin", email: "a@b.c" } } as never, "");
    expect(Date.now() - began).toBeLessThan(5_000);
    // Slack answered nothing: the client stays the owner's (the safe side), and the next read within the window does not ask again.
    expect((r as { applied: Record<string, string> }).applied.slack).toBeUndefined();
  });

  it("never relabels an owner's own saved Slack client on an upgrade", async () => {
    store.delMeta("organisation_client:slack");
    store.delMeta("organisation_client_backfilled");
    store.delMeta("organisation_client_slack_backfilled");
    store.delMeta("organisation_client_slack_checked");
    store.setMeta("organisation", "polygon");
    liveClient = "111222333.444555666";
    slackAuth.forget();
    const r = await owner("GET", "/api/organisations");
    expect(r.json.applied.slack).toBeUndefined();
    // The question is settled: a later read does not ask again and relabel the own app.
    expect(store.meta("organisation_client_slack_backfilled")).toBe("1");
  });

  it("refuses a Client ID Slack doesn't have, with Slack's error, and saves nothing", async () => {
    store.delMeta("organisation_client:slack");
    const before = saves("slack").length;
    // An organisation whose catalog value Slack doesn't have: refused as Slack says, nothing written.
    (organisations[0]!.clients.find((c) => c.secret === "slack_client_id") as { value: string }).value = "999999999999.999999999999";
    const r = await owner("POST", "/api/organisations/polygon/apply", { module: "slack", explicit: true });
    (organisations[0]!.clients.find((c) => c.secret === "slack_client_id") as { value: string }).value = CATALOG;
    expect(r.json.results).toEqual([{ module: "slack", secret: "slack_client_id", ok: false, error: "invalid_client_id" }]);
    expect(r.json.ok).toBe(false);
    expect(saves("slack")).toHaveLength(before);
    expect(store.meta("organisation_client:slack")).toBeUndefined();
  });
});
