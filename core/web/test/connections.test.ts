// The Connections door (web/src/Connections.tsx) and the setup flow (web/src/SetupFlow.tsx), against the kernel's shapes.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConnectButton } from "../src/Connect";
import { ConnectionsView } from "../src/Connections";
import { ReconnectBanner } from "../src/ReconnectBanner";
import { SetupFlow } from "../src/SetupFlow";
import { resetEventsForTest } from "../src/events";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CLOSED = 2;
  static last: FakeEventSource | undefined;
  readyState = 0;
  onerror: (() => void) | null = null;
  private on = new Map<string, ((e: { data: string }) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, h: (e: { data: string }) => void) {
    this.on.set(name, [...(this.on.get(name) ?? []), h]);
  }
  emit(name: string, data = "{}") {
    for (const h of this.on.get(name) ?? []) h({ data });
  }
  close() {}
}

const tile = (name: string, view: object, more: object = {}) => ({
  name, module: name, title: name[0]!.toUpperCase() + name.slice(1), kind: "connection", view, account: null, lines: null, accounts: null,
  connectedAt: null, lastOkAt: null, signin: { id: name, mode: "redirect", offer: false }, setup: null, bulkIngest: false, ...more,
});
const github = tile("github", { state: "needs_reconnect", label: "Needs reconnecting", why: "The sign-in stopped working.", action: { kind: "reconnect", label: "Reconnect" } }, { lastOkAt: "2026-12-01T00:00:00Z" });
const notion = tile("notion", { state: "connected", label: "Connected" }, { account: "alex@acme.test" });
const linear = tile("linear", { state: "not_connected", label: "Not connected", action: { kind: "connect", label: "Connect" } });
const list = { tiles: [github, notion, linear], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "openrouter", providers: [] } };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  resetEventsForTest();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};
async function mount(node: React.ReactElement, routes: Record<string, (body: unknown) => unknown>) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, method, body });
    const r = routes[`${method} ${path}`];
    return r ? reply(200, r(body)) : reply(404, { code: "not_found", why: path });
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await settle();
  return { el, calls };
}
const button = (el: ParentNode, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;

describe("Connect through the Connections door: a pairing adapter", () => {
  // The sign-in is named `telegram`, the connection `telegram_account`: every pairing call carries the connection's name.
  const telegram = tile("telegram_account", { state: "not_connected", label: "Not connected", action: { kind: "connect", label: "Connect" } }, { title: "Telegram", signin: { id: "telegram", mode: "qr", offer: false, phone: false } });
  it("starts, follows and cancels by the connection name, never asking for a sign-in by id", async () => {
    const { el, calls } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), {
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
  it("the Connections tile shows the reconnect state for an expired connection, the door shows no banner, and a never-connected one shows none", async () => {
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => list });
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
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => fresh });
    expect(el.textContent).not.toContain("Needs you");
    const primaries = [...el.querySelectorAll(".primary")];
    expect(primaries.map((p) => p.textContent)).toEqual(["Connect a model"]);
  });

  it("with a model connected and nothing broken, adding a connection is the one primary action", async () => {
    const on = { id: "openrouter", label: "OpenRouter", terms: "", connection: "openrouter", view: { state: "connected", label: "Connected" }, account: null, key: true };
    const calm = { ...list, tiles: [linear], model: { active: "openrouter", providers: [on] } };
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => calm });
    expect([...el.querySelectorAll(".primary")].map((p) => p.textContent)).toEqual(["Add connection"]);
  });

  it("a problem shows a plain line, with the kernel's detail folded under Details on the tile and in the dialog; a friendly why stays", async () => {
    const raw = "module channel-push has no worker yet: these tools are not implemented";
    const push = tile("push", { state: "problem", label: "Problem", why: raw, action: { kind: "reconnect", label: "Reconnect" } });
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => ({ ...list, tiles: [push, github, notion, linear] }) });
    expect(el.textContent).toContain("Not working right now");
    expect(el.textContent).toContain("The sign-in stopped working.");
    const onTile = [...el.querySelectorAll<HTMLElement>(".ui-tile")].find((t) => t.textContent?.includes("Push"))!;
    expect(onTile.querySelector(".ui-tile-desc")!.textContent).toBe("Not working right now");
    expect(onTile.querySelector(".ui-tile-facts .ui-disc-btn")!.getAttribute("aria-expanded")).toBe("false");
    // A healthy connected tile asks nothing of the owner.
    const healthy = [...el.querySelectorAll<HTMLElement>(".ui-tile")].find((t) => t.textContent?.includes("Notion"))!;
    expect(healthy.querySelector(".ui-tile-action")).toBeNull();
    await act(async () => button(el, "Push").click());
    await settle();
    const dlg = document.querySelector("dialog[aria-label=Push]");
    expect(dlg).not.toBeNull();
    const details = [...dlg!.querySelectorAll<HTMLElement>(".ui-disc")].find((d) => d.querySelector(".ui-disc-btn")?.textContent === "Details")!;
    expect(details.querySelector(".ui-disc-btn")!.getAttribute("aria-expanded")).toBe("false");
    expect(details.textContent).toContain(raw);
    expect(dlg!.querySelector(".conn-state")!.textContent).not.toContain(raw);
  });

  it("Ingest everything in a tile's detail posts the switch", async () => {
    const { el, calls } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), {
      "GET /api/connections": () => list,
      "POST /api/connections/notion/ingest": () => ({ ok: true }),
    });
    await act(async () => button(el, "Notion").click());
    await settle();
    const sw = document.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!;
    await act(async () => sw.click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/notion/ingest")?.body).toEqual({ on: true });
  });
});

describe("The Connections door", () => {
  const acme = { id: "acme", name: "Acme", domains: ["acme.test"], connections: ["glean"] };
  it("links to Add connection and keeps the organisation line", async () => {
    const door = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => ({ ...list, organisations: [acme], organisation: { chosen: "acme", suggested: "acme" } }) });
    expect(door.el.querySelector<HTMLAnchorElement>('a[href="#/connections/add"]')?.textContent).toBe("Add connection");
    expect(door.el.textContent).toContain("Signing in with Acme's apps");
  });
  it("saves the picked organisation as the organisation setting, and None gives your own apps back", async () => {
    let chosen: string | null = null;
    const door = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), {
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

describe("Reconnect banner", () => {
  const banner = { "GET /api/connections/banner": () => ({ rows: [{ connection: "github", name: "GitHub" }] }) };
  it("names what worked and stopped; with one lapsed sign-in it reconnects it on the spot", async () => {
    const { el } = await mount(createElement(ReconnectBanner), { ...banner, "GET /api/connections": () => list });
    expect(el.textContent).toContain("GitHub needs reconnecting");
    await settle();
    expect(el.querySelector("button")?.textContent).toBe("Reconnect");
    expect(el.querySelector("a[href='#/connections']")).toBeNull();
  });

  it("links to the door for several, or for a connection that cannot sign in from here", async () => {
    const two = { "GET /api/connections/banner": () => ({ rows: [{ connection: "github", name: "GitHub" }, { connection: "notion", name: "Notion" }] }) };
    const several = await mount(createElement(ReconnectBanner), { ...two, "GET /api/connections": () => list });
    expect(several.el.textContent).toContain("GitHub and Notion need reconnecting");
    const link = several.el.querySelector("a[href='#/connections']");
    expect(link?.classList.contains("btn")).toBe(true);
    expect(link?.classList.contains("primary")).toBe(false);
    const lone = await mount(createElement(ReconnectBanner), { ...banner, "GET /api/connections": () => ({ ...list, tiles: [] }) });
    await settle();
    expect(lone.el.querySelector("a[href='#/connections']")?.textContent).toBe("Reconnect");
  });
});

describe("Setup flow", () => {
  it("shows each step's own title and instructions: marked list items, a Copy chip on the redirect address, no raw markers", async () => {
    const text = "1. {#client} Open [the console](https://console.example.test/clients), add this redirect: `https://board.example.test/google/callback`\n2. {#paste} Paste the **Client ID** below.";
    const guide = { module: "google", redirect: { url: "https://board.example.test/google/callback", via: "callback" }, flows: [{ id: "create", label: "Create one", steps: [{ id: "google_client_id", kind: "paste", secret: "google_client_id", title: "Make a Google app", text }] }] };
    const { el } = await mount(createElement(SetupFlow, { module: "google", onDone: () => {}, onSignIn: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/google": () => guide });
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
    const { el } = await mount(createElement(SetupFlow, { module: "google", onDone: () => {}, onSignIn: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/google": () => guide });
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
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/slack": () => guide });
    location.hash = "";
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Update the app");
  });

  it("a flow link followed while the page is already open switches to that way", async () => {
    const guide = {
      module: "slack",
      flows: [
        { id: "create", label: "Create the app", steps: [{ id: "slack_config_token", kind: "paste", secret: "slack_config_token", title: "Make the app" }] },
        { id: "update", label: "Update the app", steps: [{ id: "slack_config_token", kind: "paste", secret: "slack_config_token", title: "Update the app" }] },
      ],
    };
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/slack": () => guide });
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Make the app");
    location.hash = "#/connections/setup/slack?flow=update";
    await act(async () => void window.dispatchEvent(new Event("hashchange")));
    await settle();
    location.hash = "";
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Update the app");
  });

  it("titles a step by its id when the module wrote no title", async () => {
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), { "GET /api/connections": () => list, "GET /api/connections/setup/slack": () => ({ module: "slack", flows: [{ id: "bot", label: "Bot", steps: [{ id: "slack_config_token", kind: "paste", secret: "slack_config_token" }] }] }) });
    expect(el.querySelector(".setup-step h2")?.textContent).toContain("Slack config token");
    expect(el.querySelector(".setup-steps")).toBeNull();
  });

  const flows = { module: "slack", flows: [{ id: "bot", label: "Bot", steps: [{ id: "token", kind: "paste", secret: "bot_token" }, { id: "sign_in", kind: "wait" }] }] };
  it("sends the pasted value to the step, then finishes once this module's connection reads connected", async () => {
    let done = false;
    let slack = tile("slack", { state: "not_connected", label: "Not connected" });
    const { el, calls } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => (done = true), onSignIn: () => {} }), {
      "GET /api/connections": () => ({ ...list, tiles: [...list.tiles, slack] }),
      "GET /api/connections/setup/slack": () => flows,
      // As the kernel's setupPort.run: a paste step without its value is refused.
      "POST /api/connections/setup/slack": (b) => {
        if (!(b as { input: { value?: string } }).input.value) throw new Error("paste the bot_token as value");
        return { result: { saved: "bot_token" } };
      },
    });
    const input = el.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "xoxb-1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(el, "Save").click());
    await settle();
    expect(calls.some((c) => c.path === "/api/secrets")).toBe(false);
    expect(calls.find((c) => c.path === "/api/connections/setup/slack" && c.method === "POST")?.body).toEqual({ flow: "bot", step: "token", input: { value: "xoxb-1" } });
    expect(el.textContent).toContain("Waiting for the sign-in");
    const event = async () => {
      await act(async () => {
        FakeEventSource.last!.emit("connections", JSON.stringify({ connection: "slack", module: "slack" }));
        await new Promise((r) => setTimeout(r, 300));
      });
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
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "http://localhost:8123/c/linear/auth/callback?code=x&state=y");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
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

  it("closes the tab it opened when the sign-in fails to start", async () => {
    const tab = { opener: null as unknown, location: { href: "" }, closed: false, close() { this.closed = true; } };
    stubGlobal("open", () => tab);
    const { el } = await mount(createElement(ConnectButton, { c: { id: "linear", label: "Linear" } }), {});
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(tab.closed).toBe(true);
    expect(document.body.textContent).toContain("linear");
  });
});

describe("Change access per account", () => {
  it("each healthy account of a connection with access to choose offers Change access of its own", async () => {
    const groups = [{ id: "post", label: "Post as you", scopes: ["chat:write"], on: false }];
    const two = tile("slack", { state: "connected", label: "Connected", action: { kind: "reconnect", label: "Change access" } }, { title: "Slack", account: "a", accounts: [{ id: "a", label: "Acme", state: "ok", primary: true }, { id: "b", label: "Beta", state: "ok" }], signin: { id: "slack", mode: "redirect", offer: false, phone: false, groups, granted: {}, readOnly: false, many: true } });
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => ({ ...list, tiles: [two] }) });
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

  it("unticking everything sends an empty pick, never the recommended set", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const { el, calls } = await mount(createElement(ConnectButton, { c: outlook() }), routes);
    await act(async () => button(el, "Connect").click());
    await settle();
    await act(async () => document.querySelector<HTMLInputElement>("input[name=scope-group][value=mail]")!.click());
    expect(document.body.textContent).toContain("Nothing extra ticked.");
    await act(async () => button(document.body, "Continue").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/outlook/connect")?.body).toMatchObject({ groups: [] });
  });

  it("reconnecting one account starts from that account's own grant, not the tile's start", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const { el } = await mount(createElement(ConnectButton, { c: { ...outlook({ granted: { work: ["calendar_read"] } }), account: "work" } }), routes);
    await act(async () => button(el, "Connect").click());
    await settle();
    expect([...document.querySelectorAll<HTMLInputElement>("input[name=scope-group]")].map((b) => [b.value, b.checked])).toEqual([["mail", false], ["calendar_read", true]]);
  });

  it("reconnecting an account whose grant records no scopes starts with nothing ticked, never the recommended writes", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    // The token records no `scope`: the tile starts its groups ticked for a first connect, a saved account starts from nothing.
    const jira = { id: "jira", label: "Jira", signin: { id: "jira", mode: "redirect" as const, offer: true, phone: false, groups: [{ id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface"], on: true }], granted: {}, readOnly: false, many: true } };
    const { el, calls } = await mount(createElement(ConnectButton, { c: { ...jira, account: "work" } }), { "POST /api/connections/jira/connect": () => ({ url: "https://auth.atlassian.com/authorize" }) });
    await act(async () => button(el, "Connect").click());
    await settle();
    expect([...document.querySelectorAll<HTMLInputElement>("input[name=scope-group]")].map((b) => [b.value, b.checked])).toEqual([["write", false]]);
    // Continue with nothing ticked sends no group: the reconnect asks the always scopes only.
    await act(async () => button(document.body, "Continue").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/jira/connect")?.body).toMatchObject({ groups: [] });
  });

  it("Cancel starts nothing", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const { el, calls } = await mount(createElement(ConnectButton, { c: outlook() }), routes);
    await act(async () => button(el, "Connect").click());
    await act(async () => button(document.body, "Cancel").click());
    await settle();
    expect(document.querySelector("input[name=scope-group]")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("a Jira-style write group starts ticked and unticking it sends an empty pick, so the sign-in asks the read scopes only", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const jira = { id: "jira", label: "Jira", signin: { id: "jira", mode: "redirect" as const, offer: true, phone: false, groups: [{ id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface", "write:confluence:agent-interface"], on: true }], granted: {}, readOnly: false, many: false } };
    const { el, calls } = await mount(createElement(ConnectButton, { c: jira }), { "POST /api/connections/jira/connect": () => ({ url: "https://auth.atlassian.com/authorize" }) });
    await act(async () => button(el, "Connect").click());
    await settle();
    const box = document.querySelector<HTMLInputElement>("input[name=scope-group]")!;
    expect([box.value, box.checked]).toEqual(["write", true]);
    expect(document.body.textContent).toContain("Change Jira issues and Confluence pages as you");
    await act(async () => box.click());
    expect(document.body.textContent).toContain("Nothing extra ticked.");
    await act(async () => button(document.body, "Continue").click());
    await settle();
    expect(calls.find((c) => c.path === "/api/connections/jira/connect")?.body).toMatchObject({ groups: [] });
  });

  it("an organisation's read-only app asks nothing: Connect starts at once with no groups", async () => {
    stubGlobal("open", () => ({ opener: null, location: { href: "" }, close() {} }));
    const { el, calls } = await mount(createElement(ConnectButton, { c: outlook({ readOnly: true }) }), routes);
    await act(async () => button(el, "Connect").click());
    await settle();
    expect(document.querySelector("input[name=scope-group]")).toBeNull();
    expect(calls.find((c) => c.path === "/api/connections/outlook/connect")?.body).not.toHaveProperty("groups");
  });
});

describe("the pairing step of a setup flow", () => {
  const flows = { module: "slack", flows: [{ id: "bot", label: "Bot", steps: [{ id: "slack_live_bot_token", kind: "paste", secret: "slack_live_bot_token", title: "Bot token", saved: true }, { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot", check: ["A workspace admin has approved the install"] }] }] };
  const tiles = (pairing: { paired: boolean; connection?: string }) => ({ ...list, tiles: [tile("slack", { state: "connected", label: "Connected" }, { pairing: { connection: "slack", ...pairing } })] });
  const code = { code: "c0de-c0de", expires_at: new Date(Date.now() + 900_000).toISOString(), link: "https://slack.com/app_redirect?app=A1&team=T1&tab=messages", link_label: "Open the DM with @aiden" };

  it("a paired owner sees Paired and Pair again at the pairing step, and a new code only when asked", async () => {
    const { el, calls } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), {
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
      const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), {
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

  // Two ways to receive: the first needs an app-level token, the second a signing secret; each ends at the same pairing step.
  const ways = (saved: string[]) => ({
    module: "slack",
    flows: ["socket", "http"].map((id) => ({
      id, label: id,
      steps: [
        { id: "bot", kind: "paste", secret: "bot", title: "Bot token", ...(saved.includes("bot") ? { saved: true } : {}) },
        { id: "own", kind: "paste", secret: id === "socket" ? "app" : "sign", title: id === "socket" ? "App-level token" : "Signing secret", ...(saved.includes(id === "socket" ? "app" : "sign") ? { saved: true } : {}) },
        { id: "pair", kind: "wait", pairs: "slack", title: "Pair with the bot" },
      ],
    })),
  });
  const open = async (saved: string[], paired: boolean) => {
    location.hash = "#/connections/setup/slack?pair=slack";
    const { el } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), {
      "GET /api/connections": () => tiles({ paired }),
      "GET /api/connections/setup/slack": () => ways(saved),
      "GET /api/connections/slack/owner-pairing": () => ({ paired }),
      "POST /api/connections/slack/owner-pairing": () => code,
    });
    location.hash = "";
    return el;
  };

  it("opens at the first secret still to be saved before the pairing step, in the way this owner set up", async () => {
    // Only the bot token is saved: the first way asks for its app-level token, and pairing waits.
    let el = await open(["bot"], false);
    expect(el.textContent).toContain("App-level token");
    expect(el.querySelector("input")).not.toBeNull();
    expect(el.textContent).not.toContain("c0de-c0de");
    document.body.innerHTML = "";
    // The signing secret is saved: that way is this owner's, and it opens at the pairing step.
    el = await open(["bot", "sign"], true);
    expect(el.textContent).toContain("Paired.");
    expect(el.textContent).not.toContain("App-level token");
    expect(el.querySelector("input")).toBeNull();
  });

  it("a connected, paired connection offers Pair again in its details", async () => {
    const bot = tile("slack_bot", { state: "connected", label: "Connected" }, { module: "slack", title: "Slack bot", signin: null, setup: { flow: "slack-bot", done: false }, pairing: { paired: true, connection: "slack" } });
    const { el } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), { "GET /api/connections": () => ({ ...list, tiles: [bot] }) });
    await act(async () => button(el, "Slack bot").click());
    await settle();
    const link = [...document.querySelectorAll<HTMLAnchorElement>("dialog[aria-label='Slack bot'] a.btn")].find((a) => a.textContent === "Pair again");
    expect(link?.getAttribute("href")).toBe("#/connections/setup/slack?pair=slack");
  });
});
