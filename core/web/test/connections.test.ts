// The Connections door (web/src/Connections.tsx) and the setup flow (web/src/SetupFlow.tsx), against the kernel's shapes.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { StrictMode, act, createElement } from "react";
import { ConnectButton } from "../src/Connect";
import { ConnectionsView } from "../src/Connections";
import { SetupFlow } from "../src/SetupFlow";
import { resetEventsForTest } from "../src/events";
import { stubGlobal } from "./stubs";
import { fakeEvents, mountNode, settle, typeInto, unmount } from "./render";

const tile = (name: string, view: object, more: object = {}) => ({
  name, module: name, title: name[0]!.toUpperCase() + name.slice(1), kind: "connection", view, account: null, lines: null, accounts: null,
  connectedAt: null, lastOkAt: null, signin: { id: name, mode: "redirect", offer: false }, setup: null, bulkIngest: false, tools: { read: 0, write: 0 }, usedBy: [], ...more,
});
const github = tile("github", { state: "needs_reconnect", label: "Needs reconnecting", why: "The sign-in stopped working.", action: { kind: "reconnect", label: "Reconnect" } }, { lastOkAt: "2026-12-01T00:00:00Z" });
const notion = tile("notion", { state: "connected", label: "Connected" }, { account: "alex@acme.test" });
const linear = tile("linear", { state: "not_connected", label: "Not connected", action: { kind: "connect", label: "Connect" } });
const list = { tiles: [github, notion, linear], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "openrouter", providers: [] } };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

let events: ReturnType<typeof fakeEvents>;
async function mount(node: React.ReactElement, routes: Record<string, (body: unknown) => unknown>) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  events = fakeEvents();
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, method, body });
    const r = routes[`${method} ${path}`];
    const out = r?.(body);
    // A route may answer a refusal: `{ refuse: [status, body] }`.
    if (out && typeof out === "object" && "refuse" in out) return reply(...(out.refuse as [number, unknown]));
    return r ? reply(200, out) : reply(404, { code: "not_found", why: path });
  }));
  const el = await mountNode(node);
  await settle();
  return { el, calls };
}
const button = (el: ParentNode, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;

describe("Connect through the Connections door: a pairing adapter", () => {
  // The sign-in is named `telegram`, the connection `telegram_account`: every pairing call carries the connection's name.
  const telegram = tile("telegram_account", { state: "not_connected", label: "Not connected", action: { kind: "connect", label: "Connect" } }, { title: "Telegram", signin: { id: "telegram", mode: "qr", offer: false, phone: false } });
  it("starts, follows and cancels by the connection name, never asking for a sign-in by id", async () => {
    const { el, calls } = await mount(createElement(ConnectionsView, {}), {
      "GET /api/connections": () => ({ ...list, tiles: [telegram] }),
      "POST /api/connections/telegram_account/connect": () => ({ pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } }),
      "GET /api/connections/telegram_account/pair": () => ({ state: "waiting", step: { kind: "qr", value: "tg://login?token=2" } }),
      "POST /api/connections/telegram_account/pair/cancel": () => ({ ok: true }),
    });
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/telegram_account/connect")?.method).toBe("POST");
    expect(document.querySelector("svg.devsign-qr")).not.toBeNull();
    await act(async () => button(document.body, "Cancel").click());
    await settle();
    expect(calls.some((c) => c.path === "/api/connections/telegram_account/pair/cancel")).toBe(true);
    expect(calls.some((c) => c.path.startsWith("/api/sign-ins") || c.path.includes("/telegram/") || c.path.includes("/api/connections/telegram/"))).toBe(false);
  });
});

describe("Connections door", () => {
  it("lists a package that only brings a connection, to set up if it is off and to install if a source has it", async () => {
    const module = { name: "acme_crm", title: "Acme CRM", description: "Your CRM.", tier: "official", on: false, running: false, why: null, source: null, rev: 1, requires: [], neededBy: [], advisories: [], newer: null, brings: "connections" };
    const listing = { name: "tracker", marketplace: "acme", title: "Tracker", description: "Your issues.", sha: "a".repeat(40), from: { url: "https://github.com/acme/m", path: "tracker" }, consent: { lines: [], needs: [], settings: [], sample: "", recipe: false, brings: "connections" } };
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => list, "GET /api/modules": () => ({ modules: [module], library: [listing], problems: [] }) });
    const rows = [...el.querySelectorAll(".svc-grid > li")].map((r) => r.textContent);
    expect(rows.find((r) => r?.includes("Acme CRM"))).toContain("Set up");
    expect(rows.find((r) => r?.includes("Tracker"))).toContain("Install");
  });

  it("a module's connection says who uses it, and See its tools lists each with who holds it", async () => {
    const sheets = tile("sheets", { state: "connected", label: "Connected" }, { tools: { read: 2, write: 1 }, usedBy: [{ agent: { key: "aiden", name: "Aiden" }, writes: false }] });
    const held = (granted: boolean) => [{ name: "read_sheet", class: "read", granted }, { name: "find_sheet", class: "read", granted: false }, { name: "write_sheet", class: "write", granted: false }];
    const { el } = await mount(createElement(ConnectionsView, {}), {
      "GET /api/connections": () => ({ ...list, tiles: [sheets] }),
      "GET /api/connections/added/sheets/access": () => ({ agents: [{ id: "a1", key: "aiden", name: "Aiden", job: null, rev: 0, tools: held(true) }, { id: "a2", key: "scout", name: "Scout", job: null, rev: 0, tools: held(false) }] }),
    });
    expect(el.querySelector(".svc")!.textContent).toContain("Used by Aiden");
    await act(async () => button(el, "Sheets").click());
    await act(async () => button(document.body, "See its tools").click());
    await settle();
    const text = document.body.textContent ?? "";
    expect(text).toContain("Reads (2)");
    expect(text).toContain("Writes (1)");
    expect(text).toMatch(/read_sheet\s*Aiden/);
    expect(text).toContain("No agent holds it");
  });

  it("the Connections tile shows the reconnect state for an expired connection, the door shows no banner, and a never-connected one shows none", async () => {
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => list });
    expect(el.querySelector(".ui-banner")).toBeNull();
    const needs = [...el.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent?.startsWith("Needs you"))!;
    expect(needs.textContent).toContain("Github");
    expect(needs.textContent).toContain("Needs reconnecting");
    expect(needs.textContent).toContain("Reconnect");
    // The never-connected one sits in its own list with Connect, not under Needs you.
    expect(needs.textContent).not.toContain("Linear");
    expect(el.textContent).toContain("Linear");
    expect(el.textContent).not.toMatch(/Linear[^]*needs reconnecting/i);
    // One primary at a time: the broken tile's Reconnect.
    expect(el.querySelectorAll("button.primary").length).toBe(1);
  });

  it("a fresh install has one primary action: connect a model, and no optional connection under Needs you", async () => {
    const off = { id: "openrouter", label: "OpenRouter", terms: "", connection: "openrouter", view: { state: "not_connected", label: "Not connected" }, account: null, key: true };
    const notSetUp = (name: string) => tile(name, { state: "not_connected", label: "Not set up", why: "Lets Aiden use it; paste the token.", action: { kind: "setup", label: "Set up", href: `#/connections/setup/${name}` } }, { setup: { flow: name, done: false } });
    const fresh = { ...list, tiles: [notSetUp("auditor"), notSetUp("slack"), linear], model: { active: "openrouter", providers: [off] } };
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => fresh });
    expect(el.textContent).not.toContain("Needs you");
    const primaries = [...el.querySelectorAll(".primary")];
    expect(primaries.map((p) => p.textContent)).toEqual(["Connect a model"]);
  });

  it("a vendor retried by itself sits with the working ones, says so plainly and offers a check, and a refused app points at its settings", async () => {
    const slow = tile("slow", { state: "retrying", label: "Not answering, retrying", why: "Slow is unavailable: it answered 502" }, { lastOkAt: "2026-12-01T00:00:00Z" });
    const refused = tile("vendor", { state: "needs_reconnect", label: "Sign-in app refused", why: "Vendor refused the sign-in app (invalid_client): check its client id and secret", action: { kind: "setup", label: "Fix app settings", href: "#/connections/setup/vendor?flow=app" }, secondary: { kind: "reconnect", label: "Reconnect" } }, { lastOkAt: "2026-12-01T00:00:00Z" });
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [slow, refused, notion, linear] }) });
    const onTile = (name: string) => [...el.querySelectorAll<HTMLElement>(".svc-card, .svc-grid > .svc")].find((t) => t.textContent?.includes(name))!;
    expect(onTile("Slow").querySelector(".svc-sub")!.textContent).toContain("Retried by itself; no need to reconnect");
    expect(onTile("Slow").textContent).toContain("Check again");
    expect(onTile("Slow").textContent).not.toContain("Reconnect");
    // Not the owner's yet: only the refused app needs them, and its one primary action is the app's settings.
    expect(el.textContent).toContain("Needs you");
    const fix = onTile("Vendor").querySelector<HTMLAnchorElement>("a.btn")!;
    expect(fix.textContent).toBe("Fix app settings");
    expect(fix.getAttribute("href")).toBe("#/connections/setup/vendor?flow=app");
    expect(onTile("Vendor").textContent).toContain("Reconnect");
    expect(onTile("Slow").querySelector(".primary")).toBeNull();
  });

  it("a problem shows a plain line, with the kernel's detail folded under Details on the tile and in the dialog; a friendly why stays", async () => {
    const raw = "module channel-push has no worker yet: these tools are not implemented";
    const push = tile("push", { state: "problem", label: "Problem", why: raw, action: { kind: "reconnect", label: "Reconnect" } });
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [push, github, notion, linear] }) });
    expect(el.textContent).toContain("Not working right now");
    expect(el.textContent).toContain("The sign-in stopped working.");
    const onTile = [...el.querySelectorAll<HTMLElement>(".svc-card, .svc-grid > .svc")].find((t) => t.textContent?.includes("Push"))!;
    expect(onTile.querySelector(".svc-why")!.textContent).toBe("Not working right now");
    expect(onTile.querySelector(".ui-disc-btn")!.getAttribute("aria-expanded")).toBe("false");
    // A healthy connected one offers only its details.
    const healthy = [...el.querySelectorAll<HTMLElement>(".svc-card, .svc-grid > .svc")].find((t) => t.textContent?.includes("Notion"))!;
    expect([...healthy.querySelectorAll(".svc-acts button, .svc-acts a")].map((b) => b.textContent)).toEqual(["Manage"]);
    await act(async () => button(el, "Push").click());
    await settle();
    const dlg = document.querySelector("dialog[aria-label=Push]");
    expect(dlg).not.toBeNull();
    const details = [...dlg!.querySelectorAll<HTMLElement>(".ui-disc")].find((d) => d.querySelector(".ui-disc-btn")?.textContent === "Details")!;
    expect(details.querySelector(".ui-disc-btn")!.getAttribute("aria-expanded")).toBe("false");
    expect(details.textContent).toContain(raw);
    expect(dlg!.querySelector(".conn-state")!.textContent).not.toContain(raw);
  });

});

describe("The Connections door", () => {
  const acme = { id: "acme", name: "Acme", domains: ["acme.test"], connections: ["glean"] };
  it("saves the picked organisation as the organisation setting, and None gives your own apps back", async () => {
    let chosen: string | null = null;
    const door = await mount(createElement(ConnectionsView, {}), {
      "GET /api/connections": () => ({ ...list, organisations: [acme], organisation: { chosen, suggested: "acme" } }),
      "POST /api/connections/organisation": (b) => ((chosen = (b as { id: string | null }).id), { ok: true, results: [{ module: "glean", secret: "glean_client_id", ok: true }] }),
    });
    await act(async () => button(door.el, "Choose organisation").click());
    // The one matching the owner's email is picked already.
    await act(async () => button(document.body, "Use Acme").click());
    await settle();
    expect(door.calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([["/api/connections/organisation", { id: "acme" }]]);
    expect(door.el.textContent).toContain("Signing in with Acme's apps");
    await act(async () => button(door.el, "Change organisation").click());
    await act(async () => button(document.body, "Change").click());
    await act(async () => (document.body.querySelector<HTMLInputElement>('input[type="radio"][name="organisation"]:not(:checked)'))!.click());
    await act(async () => button(document.body, "Use my own apps").click());
    await settle();
    expect(door.calls.filter((c) => c.method === "POST").at(-1)?.body).toEqual({ id: null });
  });
});

describe("Setup flow", () => {
  it("shows each step's own title and instructions: marked list items, a Copy chip on the redirect address, no raw markers", async () => {
    const text = "1. {#client} Open [the console](https://console.example.test/clients), add this redirect: `https://board.example.test/google/callback`\n2. {#paste} Paste the **Client ID** below.";
    const guide = { module: "google", redirect: { url: "https://board.example.test/google/callback", via: "callback" }, flows: [{ id: "create", label: "Create one", steps: [{ id: "google_client_id", kind: "paste", secret: "google_client_id", title: "Make a Google app", text }] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "google", onDone: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/google": () => guide });
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Make a Google app");
    expect(el.querySelector(".setup-steps")?.textContent).toContain("Open the console");
    expect(el.textContent).not.toContain("{#");
    expect(el.querySelector("#step-client")).not.toBeNull();
    expect(el.querySelector(".setup-chip code")?.textContent).toBe("https://board.example.test/google/callback");
    expect(el.querySelector(".setup-chip .setup-copy")?.textContent).toBe("Copy");
    expect(el.querySelector("a.setup-link-btn")?.getAttribute("href")).toBe("https://console.example.test/clients");
  });

  it("a recovery link that names a step opens the way holding it, and keeps its instructions in view once done", async () => {
    location.hash = "#/connections/setup/google?step=audience";
    const guide = {
      module: "google",
      flows: [
        { id: "colleague", label: "I already have a client", steps: [{ id: "google_client_id", kind: "paste", secret: "google_client_id", title: "Ask for the client", text: "1. {#client} Ask a colleague." }] },
        { id: "create", label: "Create one", steps: [{ id: "google_client_id", kind: "paste", secret: "google_client_id", title: "Make a Google app", text: "1. {#audience} Pick the audience." }, { id: "connect", kind: "wait", title: "Connect Google", text: "Redo the [audience step](#/connections/setup/google?step=audience)." }] },
      ],
    };
    const { el } = await mount(createElement(SetupFlow, { module: "google", onDone: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/google": () => guide });
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Make a Google app");
    expect(el.querySelector("#step-audience")?.textContent).toContain("Pick the audience.");
    // The same link followed inside the open page, from another way.
    location.hash = "";
    await act(async () => {
      el.querySelectorAll<HTMLButtonElement>("[role=radio], button").forEach((b) => b.textContent === "I already have a client" && b.click());
    });
    await settle();
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Ask for the client");
    location.hash = "#/connections/setup/google?step=audience";
    await act(async () => void window.dispatchEvent(new Event("hashchange")));
    await settle();
    location.hash = "";
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Make a Google app");
  });

  it("a link that names the way (Aiden's chat walk-through) opens that way, not the first", async () => {
    location.hash = "#/connections/setup/slack?flow=update";
    const guide = {
      module: "slack",
      flows: [
        { id: "create", label: "Create the app", steps: [{ id: "slack_config_token", kind: "paste", secret: "slack_config_token", title: "Make the app" }] },
        { id: "update", label: "Update the app", steps: [{ id: "slack_config_token", kind: "paste", secret: "slack_config_token", title: "Update the app" }] },
      ],
    };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/slack": () => guide });
    location.hash = "";
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Update the app");
  });

  const flows = { module: "slack", flows: [{ id: "bot", label: "Bot", steps: [{ id: "token", kind: "paste", secret: "bot_token" }, { id: "sign_in", kind: "wait" }] }] };
  it("sends the pasted value to the step, then finishes once this module's connection reads connected", async () => {
    let done = false;
    let slack = tile("slack", { state: "not_connected", label: "Not connected" });
    const { el, calls } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => (done = true) }), {
      "GET /api/connections": () => ({ ...list, tiles: [...list.tiles, slack] }),
      "GET /api/connections/setup/slack": () => flows,
      // As the kernel's setupPort.run: a paste step without its value is refused.
      "POST /api/connections/setup/slack": (b) => {
        if (!(b as { input: { value?: string } }).input.value) throw new Error("paste the bot_token as value");
        return { result: { saved: "bot_token" } };
      },
    });
    const input = el.querySelector<HTMLInputElement>('input[type="password"]')!;
    await typeInto(input, "xoxb-1");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(calls.some((c) => c.path === "/api/secrets")).toBe(false);
    expect(calls.find((c) => c.path === "/api/connections/setup/slack" && c.method === "POST")?.body).toEqual({ flow: "bot", step: "token", input: { value: "xoxb-1" } });
    expect(el.textContent).toContain("Waiting for the sign-in");
    const event = async () => {
      await events.emit("connections", { connection: "slack", module: "slack" });
      await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
      await settle();
    };
    // An event for this module while its connection has a problem is not a sign-in.
    slack = tile("slack", { state: "problem", label: "Problem", why: "refused" });
    await event();
    expect(el.textContent).toContain("Waiting for the sign-in");
    slack = tile("slack", { state: "connected", label: "Connected" });
    await event();
    expect(el.textContent).not.toContain("Waiting for the sign-in");
    await act(async () => button(el, "Done").click());
    expect(done).toBe(true);
  });
});

describe("Setup flow: skip, a device, a reinstall", () => {
  const guide = (steps: object[]) => ({ module: "push", flows: [{ id: "phone", label: "Phone", steps }] });
  it("Skip this step keeps the skip on the module and leaves the page", async () => {
    let done = false;
    const { el, calls } = await mount(createElement(SetupFlow, { module: "push", onDone: () => (done = true) }), {
      "GET /api/connections": () => list,
      "GET /api/connections/setup/push": () => guide([{ id: "token", kind: "paste", secret: "tok" }]),
      "POST /api/connections/setup/push/skip": () => ({ ok: true }),
    });
    await act(async () => button(el, "Skip this step").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/setup/push/skip")?.body).toEqual({ skipped: true });
    expect(done).toBe(true);
  });

  it("a wait step with a link opens the page where the owner does it, with no sign-in wait text", async () => {
    const { el } = await mount(createElement(SetupFlow, { module: "push", onDone: () => {} }), {
      "GET /api/connections": () => list,
      "GET /api/connections/setup/push": () => guide([{ id: "pair", kind: "wait", title: "Turn on a device", link: { label: "Open Phone app settings", href: "#/settings/notifications" }, confirm: "I turned it on" }]),
    });
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Turn on a device");
    expect(el.querySelector("a.btn.primary")?.getAttribute("href")).toBe("#/settings/notifications");
    expect(el.textContent).not.toContain("Waiting for the sign-in");
    await act(async () => button(el, "I turned it on").click());
    await settle();
    expect(el.textContent).toContain("Set up.");
  });

  it("a wait step with a confirm button ends when the owner presses it", async () => {
    const { el } = await mount(createElement(SetupFlow, { module: "push", onDone: () => {} }), {
      "GET /api/connections": () => list,
      "GET /api/connections/setup/push": () => guide([{ id: "reinstall", kind: "wait", title: "Reinstall the app", confirm: "I reinstalled it" }]),
    });
    await act(async () => button(el, "I reinstalled it").click());
    await settle();
    expect(el.textContent).toContain("Set up.");
  });
});

describe("Connections door: a failed sign-in and dismissed suggestions", () => {
  afterEach(() => void (location.hash = ""));
  it("a sign-in that came back with error= says why on the tile's dialog, with the way to redo the setup, until dismissed", async () => {
    location.hash = "#/connections?connect=linear&error=the%20vendor%20refused%20the%20sign-in%3A%20access_denied";
    // A sign-in tile carries no `setup` of its own: the guide is what its module declares.
    const { el } = await mount(createElement(ConnectionsView, {}), {
      "GET /api/connections": () => list,
      "GET /api/connections/setup/linear": () => ({ module: "linear", flows: [{ id: "app", label: "App", steps: [{ id: "id", kind: "paste", secret: "linear_client_id" }] }] }),
    });
    const text = document.body.textContent ?? "";
    expect(text).toContain("The sign-in didn't finish: the vendor refused the sign-in: access_denied.");
    expect(document.body.querySelector('a[href="#/connections/setup/linear"]')?.textContent).toBe("Review its setup steps");
    await act(async () => button(document.body, "Dismiss").click());
    expect(document.body.textContent).not.toContain("The sign-in didn't finish");
    expect(location.hash).toBe("#/connections");
    expect(el).toBeTruthy();
  });

  it("a failure names its connection: another tile's dialog does not show it", async () => {
    location.hash = "#/connections?connect=github&error=denied";
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => list, "GET /api/connections/setup/github": () => ({ module: "github", flows: [] }) });
    expect(([...document.querySelectorAll("dialog")].at(-1)?.textContent ?? "")).toContain("The sign-in didn't finish");
    await act(async () => button(document.body, "Close").click());
    await act(async () => void [...el.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes("Notion"))?.click());
    await settle();
    expect(([...document.querySelectorAll("dialog")].at(-1)?.textContent ?? "")).not.toContain("The sign-in didn't finish");
    expect(el.querySelector(".ui-banner")?.textContent).toContain("denied");
  });

  it("without a connection to name, the page says it above the tiles", async () => {
    location.hash = "#/connections?error=this%20sign-in%20link%20expired";
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => list });
    expect(el.querySelector(".ui-banner")?.textContent).toContain("this sign-in link expired");
  });

  it("a suggestion line has a Dismiss that is kept on the connection", async () => {
    location.hash = "#/connections";
    let lines = [{ label: "Review as an App", value: "Not set up", state: "warn", key: "app-review" }];
    const hub = tile("hub", { state: "connected", label: "Connected" }, { get lines() { return lines; } });
    const { el, calls } = await mount(createElement(ConnectionsView, {}), {
      "GET /api/connections": () => ({ ...list, tiles: [hub] }),
      "POST /api/connections/hub/dismiss": () => ((lines = []), { ok: true }),
    });
    const open = [...el.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes("Hub"));
    await act(async () => open?.click());
    await settle();
    await act(async () => button(document.body, "Dismiss").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/hub/dismiss")?.body).toEqual({ key: "app-review" });
  });
});

describe("Connect dialog", () => {
  it("redeems a pasted callback address through the kernel's finish route when the tab ended on a page this browser can't open", async () => {
    stubGlobal("open", () => null);
    let closed = false;
    const { el, calls } = await mount(createElement(ConnectButton, { c: { id: "linear", label: "Linear" }, onClose: () => (closed = true) }), {
      "POST /api/connections/linear/connect": () => ({ url: "https://linear.example/authorize" }),
      "POST /c/linear/auth/finish": () => ({ ok: true }),
      "POST /api/connections/linear/test": () => ({ state: "connected" }),
    });
    await act(async () => button(el, "Connect").click());
    await settle();
    const input = document.querySelector<HTMLInputElement>("details input")!;
    expect(input).not.toBeNull();
    await typeInto(input, "http://localhost:8123/c/linear/auth/callback?code=x&state=y");
    await act(async () => button(document.body, "Finish connecting").click());
    await settle();
    expect(calls.find((c) => c.path === "/c/linear/auth/finish")?.body).toEqual({ url: "http://localhost:8123/c/linear/auth/callback?code=x&state=y" });
    expect(closed).toBe(true);
  });

  it("opens the sign-in tab inside the click, starts one sign-in under StrictMode, and sends the tab to the vendor once the kernel answers", async () => {
    const tab = { opener: "kept" as unknown, location: { href: "" }, closed: false, close() { this.closed = true; } };
    const opened: string[] = [];
    stubGlobal("open", (url: string) => (opened.push(url), tab));
    const { el, calls } = await mount(createElement(StrictMode, null, createElement(ConnectButton, { c: { id: "linear", label: "Linear" } })), {
      "POST /api/connections/linear/connect": () => ({ url: "https://linear.example/authorize" }),
    });
    // Nothing starts until the press: the tab is not opened from a mount effect.
    expect(opened).toEqual([]);
    expect(calls).toEqual([]);
    const press = button(el, "Connect");
    let during = 0;
    await act(async () => {
      press.click();
      during = opened.length;
    });
    await settle();
    expect(during).toBe(1);
    expect(opened).toEqual(["about:blank"]);
    expect(calls.filter((c) => c.path === "/api/connections/linear/connect")).toHaveLength(1);
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe("https://linear.example/authorize");
  });

});

describe("Change access per account", () => {
  it("each healthy account of a connection with access to choose offers Change access of its own", async () => {
    const groups = [{ id: "post", label: "Post as you", scopes: ["chat:write"], on: false }];
    const two = tile("slack", { state: "connected", label: "Connected", action: { kind: "reconnect", label: "Change access" } }, { title: "Slack", account: "a", accounts: [{ id: "a", label: "Acme", state: "ok", primary: true }, { id: "b", label: "Beta", state: "ok" }], signin: { id: "slack", mode: "redirect", offer: false, phone: false, groups, granted: {}, readOnly: false, many: true } });
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [two] }) });
    await act(async () => button(el, "Slack").click());
    await settle();
    const dlg = document.querySelector("dialog[aria-label=Slack]")!;
    // The connection's own action, then one in each account's row.
    const rows = [...dlg.querySelectorAll(".conn-lines li")].filter((li) => li.textContent?.includes("Change access"));
    expect(rows).toHaveLength(2);
  });
});

describe("Connect asks what the product may do", () => {
  const groups = [
    { id: "mail", label: "Read, draft and send your Outlook mail", scopes: ["Mail.ReadWrite", "Mail.Send"], on: true },
    { id: "calendar_read", label: "Read your Outlook calendar", scopes: ["Calendars.Read"], on: false },
  ];
  const outlook = (extra: object = {}) => ({ id: "outlook", label: "Outlook", signin: { id: "outlook", mode: "redirect" as const, offer: true, phone: false, groups, granted: {}, readOnly: false, many: false, ...extra } });
  const routes = { "POST /api/connections/outlook/connect": () => ({ url: "https://login.example/authorize" }) };

  it("shows the groups (the recommended ones ticked), opens no tab until Continue, and sends exactly the ticked groups", async () => {
    const opened: string[] = [];
    stubGlobal("open", (url: string) => (opened.push(url), { opener: null, location: { href: "" }, close() {} }));
    const { el, calls } = await mount(createElement(ConnectButton, { c: outlook() }), routes);
    await act(async () => button(el, "Connect").click());
    await settle();
    const boxes = [...document.querySelectorAll<HTMLInputElement>("input[name=scope-group]")];
    expect(boxes.map((b) => [b.value, b.checked])).toEqual([["mail", true], ["calendar_read", false]]);
    expect(document.body.textContent).toContain("Read your Outlook calendar");
    expect(opened).toEqual([]);
    expect(calls.some((c) => c.path.endsWith("/connect"))).toBe(false);
    await act(async () => boxes[1]!.click());
    await act(async () => button(document.body, "Continue").click());
    await settle();
    expect(opened).toEqual(["about:blank"]);
    expect(calls.find((c) => c.path === "/api/connections/outlook/connect")?.body).toMatchObject({ groups: ["mail", "calendar_read"] });
  });

  it("reconnecting one account starts from that account's own grant, not the tile's start", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const { el } = await mount(createElement(ConnectButton, { c: { ...outlook({ granted: { work: ["calendar_read"] } }), account: "work" } }), routes);
    await act(async () => button(el, "Connect").click());
    await settle();
    expect([...document.querySelectorAll<HTMLInputElement>("input[name=scope-group]")].map((b) => [b.value, b.checked])).toEqual([["mail", false], ["calendar_read", true]]);
  });

});

describe("the pairing step of a setup flow", () => {
  const flows = { module: "slack", flows: [{ id: "bot", label: "Bot", steps: [{ id: "slack_live_bot_token", kind: "paste", secret: "slack_live_bot_token", title: "Bot token", saved: true }, { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot", check: ["A workspace admin has approved the install"] }] }] };
  const tiles = (pairing: { paired: boolean; connection?: string }) => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { pairing: { connection: "slack", ...pairing } })] });
  const code = { code: "c0de-c0de", expires_at: new Date(Date.now() + 900_000).toISOString(), link: "https://slack.com/app_redirect?app=A1&team=T1&tab=messages", link_label: "Open the DM with @aiden" };

  it("a paired owner sees Paired and Pair again at the pairing step, and a new code only when asked", async () => {
    const { el, calls } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => tiles({ paired: true }),
      "GET /api/connections/setup/slack": () => flows,
      "GET /api/connections/slack/owner-pairing": () => ({ paired: true, paired_at: "2026-12-01T00:00:00.000Z" }),
      "POST /api/connections/slack/owner-pairing": () => code,
    });
    expect(el.textContent).toContain("Paired.");
    expect(el.querySelector("input")).toBeNull();
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/owner-pairing"))).toBe(false);
    await act(async () => button(el, "Pair again").click());
    await settle();
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/owner-pairing"))).toHaveLength(1);
    expect(el.textContent).toContain("c0de-c0de");
    // The link opens the DM and carries no code: the owner sends the code as the message.
    expect(el.querySelector<HTMLAnchorElement>("a.btn.primary")?.textContent).toBe("Open the DM with @aiden");
  });

  it("a code unused after a minute shows what the module saw and what to check, once a poll reports it", async () => {
    // The 2 s poll runs when the test says so: the hints are hidden until a poll answers a stall.
    const interval = globalThis.setInterval;
    const polls: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => (ms === 2000 ? (polls.push(fn), 0) : interval(fn, ms))) as never);
    try {
      const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
        "GET /api/connections": () => tiles({ paired: false }),
        "GET /api/connections/setup/slack": () => flows,
        "GET /api/connections/slack/owner-pairing": () => ({ paired: false, stalled: { observed: ["The socket to Slack is not connected"] } }),
        "POST /api/connections/slack/owner-pairing": () => code,
      });
      expect(el.textContent).toContain("c0de-c0de");
      expect(polls).toHaveLength(1);
      expect(el.querySelector(".setup-stalled")).toBeNull();
      await act(async () => polls[0]!());
      await settle();
      const hints = el.querySelector(".setup-stalled")?.textContent ?? "";
      expect(hints).toContain("The socket to Slack is not connected");
      expect(hints).toContain("A workspace admin has approved the install");
    } finally {
      spy.mockRestore();
    }
  });

});

describe("a paste step needed only while unsaved", () => {
  // Slack's bot token: an https Allow saves it, so the page passes the step by; through localhost the owner pastes it.
  const flows = (saved: boolean) => ({ module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [{ id: "slack_live_bot_token", kind: "paste", secret: "slack_live_bot_token", title: "Bot token", if_unsaved: true, saved }, { id: "slack_live_app_token", kind: "paste", secret: "slack_live_app_token", title: "App-level token" }] }] });
  const open = (el: HTMLElement) => el.querySelector(".setup-step.open h2")?.textContent;
  for (const saved of [true, false])
    it(saved ? "is done once an earlier step saved its secret" : "asks for the value when nothing saved it", async () => {
      const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
        "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "not_connected", label: "Not connected" })] }),
        "GET /api/connections/setup/slack": () => flows(saved),
      });
      expect(open(el)).toContain(saved ? "App-level token" : "Bot token");
    });
});

describe("a press that saves a later step's secret", () => {
  // Slack's Create saves the client id: the steps are read again after the press, so its paste is passed by.
  it("reads the steps again, and the saved paste is done", async () => {
    let created = false;
    const flows = () => ({ module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [{ id: "create_app", kind: "action", title: "Create the app" }, { id: "slack_client_id", kind: "paste", secret: "slack_client_id", title: "Client ID", if_unsaved: true, saved: created }, { id: "slack_live_app_token", kind: "paste", secret: "slack_live_app_token", title: "App-level token" }] }] });
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "not_connected", label: "Not connected" })] }),
      "GET /api/connections/setup/slack": () => flows(),
      "POST /api/connections/setup/slack": () => ((created = true), { result: { ok: true } }),
    });
    await act(async () => button(el, "Create app").click());
    await settle();
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("App-level token");
  });
});

describe("a press whose credential save failed", () => {
  // Slack made the app, but its signing secret did not save (a vault error): the page says so and reopens that paste.
  it("shows the failure and opens the credential's step, even though an older value is saved", async () => {
    const flows = () => ({ module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [
      { id: "create_app", kind: "action", title: "Create the app" },
      { id: "slack_signing_secret", kind: "paste", secret: "slack_signing_secret", title: "Signing secret", if_unsaved: true, saved: true },
      { id: "slack_live_app_token", kind: "paste", secret: "slack_live_app_token", title: "App-level token" },
    ] }] });
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "not_connected", label: "Not connected" })] }),
      "GET /api/connections/setup/slack": () => flows(),
      "POST /api/connections/setup/slack": () => ({ result: { ok: true }, unsaved: [{ secret: "slack_signing_secret", why: "the vault refused it" }] }),
    });
    await act(async () => button(el, "Create app").click());
    await settle();
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("Signing secret");
    expect(el.textContent).toContain("could not be saved");
  });
});

describe("reopening a finished setup to pair again", () => {
  // An install set up before (its bot and app tokens saved, the one-off setup token never kept) opens at the pairing, never at step one.
  it("opens at the pairing step past a one-off token left unsaved", async () => {
    const flows = { module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [
      { id: "slack_config_token", kind: "paste", secret: "slack_config_token", title: "Make your Slack app" },
      { id: "create_app", kind: "action", title: "Create the app" },
      { id: "slack_live_bot_token", kind: "paste", secret: "slack_live_bot_token", title: "Bot token", if_unsaved: true, saved: true },
      { id: "slack_live_app_token", kind: "paste", secret: "slack_live_app_token", title: "App-level token", saved: true },
      { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot" },
    ] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { pairing: { connection: "slack", paired: false } })] }),
      "GET /api/connections/setup/slack": () => flows,
      "GET /api/connections/slack/owner-pairing": () => ({ paired: false }),
      "POST /api/connections/slack/owner-pairing": () => ({ code: "c0de-c0de", expires_at: new Date(Date.now() + 900_000).toISOString() }),
    });
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("Pair with the bot");
  });
});

describe("Connect before the sign-in has an app of its own", () => {
  // Slack's client is the one AidenHQ makes in setup: until it exists the kernel refuses `no_client`, and Connect opens the setup instead of failing.
  const slack = tile("slack", { state: "not_connected", label: "Not connected", action: { kind: "connect", label: "Connect" } }, { title: "Slack" });
  const noClient = { refuse: [409, { code: "no_client", why: "slack's client isn't set up: add its client id (and secret) on the setup page" }] };
  const guide = { module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [{ id: "allow", kind: "wait", title: "Allow it in Slack" }] }] };
  const routes = (flows: unknown = guide) => ({
    "GET /api/connections": () => ({ ...list, tiles: [slack] }),
    "POST /api/connections/slack/connect": () => noClient,
    "GET /api/connections/setup/slack": () => flows,
  });
  it("opens the module's setup and closes the dialog", async () => {
    stubGlobal("open", () => null);
    location.hash = "#/connections";
    const { el, calls } = await mount(createElement(ConnectionsView, {}), routes());
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(calls.some((c) => c.path === "/api/connections/slack/connect")).toBe(true);
    expect(location.hash).toBe("#/connections/setup/slack");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(document.body.textContent).not.toContain("client isn't set up");
    location.hash = "";
  });

  it("closes the connection's own detail when Connect was pressed inside it", async () => {
    stubGlobal("open", () => null);
    location.hash = "#/connections";
    const { el } = await mount(createElement(ConnectionsView, {}), routes());
    await act(async () => button(el, "Slack").click());
    expect(document.querySelector("dialog[open]")).not.toBeNull();
    await act(async () => button(document.body.querySelector("dialog[open]")!, "Connect").click());
    await settle();
    await act(async () => void window.dispatchEvent(new Event("hashchange")));
    expect(location.hash).toBe("#/connections/setup/slack");
    expect(document.querySelector("dialog[open]")).toBeNull();
    location.hash = "";
  });

  it("keeps the reason when the module has no setup to open, or the press was on its setup page", async () => {
    stubGlobal("open", () => null);
    location.hash = "#/connections";
    const bare = await mount(createElement(ConnectionsView, {}), routes({ module: "slack", flows: [] }));
    await act(async () => button(bare.el, "Connect").click());
    await settle();
    expect(document.body.textContent).toContain("client isn't set up");
    expect(location.hash).toBe("#/connections");
    unmount();
    location.hash = "#/connections/setup/slack";
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      ...routes(),
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "not_connected", label: "Not connected" }, { signin: { mode: "redirect", groups: [] } })] }),
    });
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(document.body.textContent).toContain("client isn't set up");
    expect(location.hash).toBe("#/connections/setup/slack");
    location.hash = "";
  });
});

describe("reopening a setup with an unconfirmed step", () => {
  // The confirmation is never skipped, wherever it sits among the saved pastes before the pairing.
  it("keeps a confirmation that comes before a saved paste", async () => {
    const flows = { module: "slack", flows: [{ id: "slack-http", label: "Connect Slack (public address)", steps: [
      { id: "events", kind: "wait", title: "Point Slack at this instance", confirm: "I pointed the app's URLs at this instance" },
      { id: "slack_signing_secret", kind: "paste", secret: "slack_signing_secret", title: "Signing secret", saved: true },
      { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot" },
    ] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { pairing: { connection: "slack", paired: false } })] }),
      "GET /api/connections/setup/slack": () => flows,
      "GET /api/connections/slack/owner-pairing": () => ({ paired: false }),
    });
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("Point Slack at this instance");
  });

  // An HTTP setup's Events API step has no saved value to prove it ran: a reload before its confirm keeps it open, not the pairing.
  it("opens at the confirmation, not the pairing", async () => {
    const flows = { module: "slack", flows: [{ id: "slack-http", label: "Connect Slack (public address)", steps: [
      { id: "create_app", kind: "action", title: "Create the app" },
      { id: "slack_signing_secret", kind: "paste", secret: "slack_signing_secret", title: "Signing secret", if_unsaved: true, saved: true },
      { id: "events", kind: "wait", title: "Point Slack at this instance", confirm: "I pointed the app's URLs at this instance" },
      { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot" },
    ] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { pairing: { connection: "slack", paired: false } })] }),
      "GET /api/connections/setup/slack": () => flows,
      "GET /api/connections/slack/owner-pairing": () => ({ paired: false }),
    });
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("Point Slack at this instance");
  });
});

describe("a step that waits for the sign-in", () => {
  // The module's own Connect is right on the step, so the setup page stays open while the vendor's tab signs in.
  it("offers the module's Connect in place", async () => {
    const flows = { module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [{ id: "allow", kind: "wait", title: "Allow it in Slack" }] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "not_connected", label: "Not connected" }, { signin: { mode: "redirect", groups: [] } })] }),
      "GET /api/connections/setup/slack": () => flows,
    });
    expect(el.querySelector(".setup-step.open button.primary, .setup-step.open .btn.primary")?.textContent).toBe("Connect");
    expect(el.querySelector(".setup-step.open a[href='#/connections']")).toBeNull();
  });

  // An old grant stays connected while a new app is made: another connection's event must not pass the Allow.
  it("ends only on an event naming its own sign-in", async () => {
    const flows = { module: "slack", flows: [{ id: "slack", label: "Connect Slack", steps: [{ id: "allow", kind: "wait", title: "Allow it in Slack" }] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { signin: { mode: "redirect", groups: [] } })] }),
      "GET /api/connections/setup/slack": () => flows,
    });
    const emit = async (info: object) => {
      await events.emit("connections", info);
      await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
    };
    await emit({ connection: "slack_bot", module: "slack" });
    expect(el.textContent).not.toContain("Set up.");
    expect(el.querySelector(".setup-step.open h2")?.textContent).toContain("Allow it in Slack");
    await emit({ connection: "slack", module: "slack" });
    expect(el.textContent).toContain("Set up.");
  });
});

describe("Connect dialog: paste way, device code", () => {
  it("restarts the sign-in on the paste way with the same account, and the return address names the connection", async () => {
    stubGlobal("open", () => null);
    const { el, calls } = await mount(createElement(ConnectButton, { c: { id: "linear", label: "Linear", account: "work" } }), {
      "POST /api/connections/linear/connect": () => ({ url: "https://linear.example/authorize" }),
    });
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(calls[0]!.body).toMatchObject({ returnTo: "/#/connections?connected=linear", account: "work" });
    await act(async () => button(document.body, "Use the paste way").click());
    await settle();
    const starts = calls.filter((c) => c.path === "/api/connections/linear/connect");
    expect(starts.length).toBe(2);
    expect(starts[1]!.body).toMatchObject({ paste: true, account: "work" });
  });

  it("shows a device code with Copy and cancels the unfinished code on close", async () => {
    stubGlobal("open", () => null);
    const { el, calls } = await mount(createElement(ConnectButton, { c: { id: "chatty", label: "Chatty" } }), {
      "POST /api/connections/chatty/connect": () => ({ device: { code: "CODE-1", verifyUrl: "https://chatty.example/device" } }),
      "POST /api/connections/chatty/test": () => ({ state: "pending" }),
      "POST /api/connections/chatty/pair/cancel": () => ({ ok: true }),
    });
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(document.body.textContent).toContain("CODE-1");
    expect(button(document.body, "Copy")).toBeDefined();
    await act(async () => button(document.body, "Close").click());
    await settle();
    expect(calls.some((c) => c.path === "/api/connections/chatty/pair/cancel")).toBe(true);
  });
});

describe("Connections door: facts and banners", () => {
  it("a connection says who uses it and how many lines need fixing, and a landed sign-in's tab says it can close", async () => {
    history.replaceState(null, "", "#/connections?connected=notion");
    const used = { ...notion, usedBy: [{ agent: { key: "a", name: "A" }, writes: false }, { agent: { key: "b", name: "B" }, writes: true }], lines: [{ label: "Calendar", value: "x", state: "warn" }, { label: "Mail", value: "y", state: "warn" }] };
    const plain = { ...linear, view: { state: "connected", label: "Connected" }, usedBy: used.usedBy };
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [used, plain] }) });
    history.replaceState(null, "", "#/");
    expect(el.textContent).toContain("Used by A and B");
    expect(el.textContent).toContain("2 to fix");
    expect(el.textContent).toContain("Notion is connected. You can close this tab.");
  });

  it("a need the connection raised shows on its tile, with its hint as the tile's action", async () => {
    const app = { ...notion, lines: [{ label: "Set up the App", value: "Agents' computers need the GitHub App to check out code", state: "warn", hint: "#/connections/setup/github?flow=app" }] };
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [app] }) });
    const tileEl = [...el.querySelectorAll(".svc-card, .svc-grid > .svc")].find((t) => t.textContent?.includes("Notion"))!;
    expect(tileEl.textContent).toContain("Agents' computers need the GitHub App to check out code");
    expect(tileEl.querySelector('a[href="#/connections/setup/github?flow=app"]')?.textContent).toBe("Set up the App");
  });

  it("a connection that stopped working keeps its own explanation and action over a leftover warning line", async () => {
    const stale = { ...github, lines: [{ label: "Add the repository", value: "acme/other is not one of the repositories agents work on: add it in the GitHub module's settings", state: "warn", hint: "#/agents/modules/github" }] };
    const { el } = await mount(createElement(ConnectionsView, {}), { "GET /api/connections": () => ({ ...list, tiles: [stale] }) });
    const tileEl = [...el.querySelectorAll(".svc-card, .svc-grid > .svc")].find((t) => t.textContent?.includes("Github"))!;
    expect(tileEl.textContent).toContain("The sign-in stopped working.");
    expect(tileEl.textContent).not.toContain("is not one of the repositories agents work on");
    expect([...tileEl.querySelectorAll("button")].map((b) => b.textContent)).toContain("Reconnect");
    expect(tileEl.querySelector('a[href="#/agents/modules/github"]')).toBeNull();
  });

});
