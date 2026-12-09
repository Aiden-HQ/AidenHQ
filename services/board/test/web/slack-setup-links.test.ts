// Settings > Connections on the Slack row: both setup pages are reachable from the connection itself, and the advanced link
// keeps its own address (#/setup/slack?path=advanced) beside the sign-in page (#/setup/slack).
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConnectionsPage } from "../../web/src/SettingsConnections";
import { forgetFlows } from "../../web/src/SetupButton";
import type { ConnectionsData } from "../../web/src/connections";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener() {}
  close() {}
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  forgetFlows();
  unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};
const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

const conns: ConnectionsData = {
  compiled: true,
  sources: [],
  sourcesError: false,
  connections: [
    {
      name: "slack",
      module: "slack",
      kind: "connection",
      transport: "http slack-mcp:8082",
      tools: { read: 3, write: 0 },
      grants: [],
      setup: "Open its setup on the board (#/setup/slack): choose your organisation's app or paste an App Configuration Token.",
      probe: null,
      signIn: { id: "slack", state: "missing", configured: true, since: "2026-12-05T00:00:00.000Z" },
    },
  ],
};

const flows = {
  board_url: "http://localhost:3121",
  flows: [
    {
      module: "slack",
      order: 30,
      title: "Slack",
      why: "Agents read Slack.",
      effort: "about a minute",
      steps: "Make the app.",
      secrets: ["slack_client_id"],
      fields: [{ secret: "slack_client_id", label: "Client ID", pattern: "^[0-9]+\\.[0-9]+$" }],
      signin: "slack",
      present: {},
      signedIn: false,
      paired: false,
      done: false,
      dismissed: false,
      advanced: { title: "Aiden's Slack bot", why: "A bot.", effort: "about 5 minutes", steps: "Install it.", capabilities: ["DM Aiden"], secrets: [], fields: [], done: false, pair_url: "http://slack-live:8089/pair" },
    },
  ],
};

it("the Slack row links to both the sign-in page and the advanced page", async () => {
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/settings/connections") return json(conns);
      if (path === "/api/setup-flows") return json(flows);
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    }),
  );
  location.hash = "#/settings/connections";
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ConnectionsPage, { conns, can: { signIn: true }, refresh: false, onRefresh: () => {}, onSignIn: () => {} })));
  await settle();
  // Open the Slack tile's dialog: the links are in it, not only as an "Advanced" link.
  const title = [...el.querySelectorAll("button")].find((b) => b.textContent === "Slack: read as you")!;
  await act(async () => title.click());
  await settle();
  const hrefs = [...document.querySelectorAll<HTMLAnchorElement>("dialog a")].map((a) => a.getAttribute("href"));
  expect(hrefs).toContain("#/setup/slack");
  expect(hrefs).toContain("#/setup/slack?path=advanced");
  expect(document.querySelector("dialog")?.textContent).toContain("Aiden's Slack bot");
});

it("the bot row's Set up opens the bot's page, not the sign-in page that already reads connected", async () => {
  const bot: ConnectionsData = {
    ...conns,
    connections: [
      { ...conns.connections[0]!, signIn: { id: "slack", state: "ok", configured: true, since: "2026-12-05T00:00:00.000Z" } },
      { name: "slack_live", module: "slack", kind: "connection", transport: "http slack-live:8089", tools: { read: 2, write: 1 }, grants: [], setup: "Set it up on the board.", signIn: null, probe: { ok: false, detail: "Bot not set up: Slack triage and 📌 tasks need it.", checkedAt: "2026-12-09T00:00:00.000Z" } },
    ],
  };
  const done = { ...flows, flows: [{ ...flows.flows[0]!, present: { slack_client_id: true }, signedIn: true, done: true }] };
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/settings/connections") return json(bot);
      if (path === "/api/setup-flows") return json(done);
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    }),
  );
  location.hash = "#/settings/connections";
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ConnectionsPage, { conns: bot, can: { signIn: true }, refresh: false, onRefresh: () => {}, onSignIn: () => {} })));
  await settle();
  const setups = [...el.querySelectorAll<HTMLAnchorElement>("a.btn")].map((a) => [a.textContent, a.getAttribute("href")]);
  expect(setups).toContainEqual(["Set up", "#/setup/slack?path=advanced"]);
});
