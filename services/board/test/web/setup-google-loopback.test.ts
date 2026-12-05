// The Google setup step, before Connect: the consent tab ends on a loopback page that can't load, and its full address is
// pasted back here. Shown in the open on both surfaces (the one-press organisation path and the ordinary Connect step), never
// only inside "Having trouble?"; where the browser is at the board's loopback the tab returns to it, so the text says
// there is nothing to paste.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SetupFlow } from "../../web/src/SetupFlow";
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

const before = [
  "**What happens next.** Google opens in a new tab and asks you to allow access. When you have allowed access, {callback_note}",
  "",
  "**If Google shows an error instead:** [redo the client step](#/setup/google?step=client).",
].join("\n");

const googleFlow = (over: Record<string, unknown> = {}) => ({
  module: "google", order: 40, title: "Google", why: "Aiden reads your calendar, Drive and Gmail.", effort: "about 5 minutes",
  steps: "Pick the way that fits you.", before_connect: before,
  secrets: ["google_client_id", "google_client_secret"],
  fields: [{ secret: "google_client_id", label: "Client ID", pattern: "^.+$" }, { secret: "google_client_secret", label: "Client secret", pattern: "^.+$" }],
  ways: [
    { id: "organisation", title: "Use your organisation's app", detail: "Nothing to make.", organisation: true },
    { id: "create", title: "Create one", detail: "Five minutes.", paste: true, fallback: true, steps: "1. {#client} Create a Desktop app." },
  ],
  connect_url: "/google/connect", present: {}, signedIn: false, paired: false, done: false, dismissed: false,
  ...over,
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://board.acme.example.com/");
  unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};
const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

async function mount(flow: unknown, boardUrl: string, orgs: unknown) {
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/setup-flows") return json({ flows: [flow], board_url: boardUrl });
    if (path === "/api/organisations") return json(orgs);
    if (path === "/api/session") return json({ mode: "lan", account: { id: "u1", email: "sam@acme.example.com", name: "Sam", role: "admin", owner: true } });
    return json({ error: `no route ${path}` });
  }));
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SetupFlow, { module: "google", onDone: () => {}, onSignIn: () => {} })));
  await settle();
  return el;
}

/** The step card whose heading ends with `title` (its number comes first). */
const card = (el: HTMLElement, title: string) =>
  [...el.querySelectorAll<HTMLElement>(".setup-step")].find((s) => (s.querySelector("h2")?.textContent ?? "").endsWith(title));
/** The card's text as a person sees it: anything inside a closed <details> is not shown. */
const visible = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const d of copy.querySelectorAll("details:not([open])")) d.remove();
  return copy.textContent ?? "";
};

const noApp = { organisations: [], suggested: null, chosen: null, applied: {} };
const withOrg = { organisations: [{ id: "acme", name: "Acme", domains: ["acme.example.com"], connections: ["google"] }], suggested: "acme", chosen: null, applied: {} };

describe("the Google step's loopback instruction before Connect", () => {
  it("shows it in the open on the ordinary Connect step", async () => {
    const el = await mount(googleFlow(), "http://192.0.2.10:3121", noApp);
    const connect = card(el, "Connect");
    expect(connect).toBeDefined();
    const shown = visible(connect!);
    expect(shown).toContain("page that can't load");
    expect(shown).toContain("paste it into the box");
    // The error-repair paragraph stays collapsed under "Having trouble?".
    const trouble = [...connect!.querySelectorAll("details")].find((d) => (d.textContent ?? "").includes("redo the client step"));
    expect(trouble?.hasAttribute("open")).toBe(false);
  });

  it("shows it in the open on the one-press organisation path", async () => {
    const el = await mount(googleFlow(), "http://192.0.2.10:3121", withOrg);
    const connect = card(el, "Connect Google");
    expect(connect).toBeDefined();
    expect(connect!.textContent).toContain("Acme's app");
    const shown = visible(connect!);
    expect(shown).toContain("page that can't load");
    expect(shown).toContain("paste it into the box");
  });

  it("says the tab comes back to this browser's loopback, even when the board's own url is its https address", async () => {
    // The person opened the board through the tunnel; the API's board_url is still the configured https name.
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://localhost:3121/");
    const el = await mount(googleFlow(), "https://board.acme.example.com", noApp);
    const connect = card(el, "Connect");
    const shown = visible(connect!);
    expect(shown).toContain("comes back to this board");
    expect(shown).not.toContain("page that can't load");
  });

  it("says the tab comes back to the board on a Web client's path (its redirect is the board's https callback)", async () => {
    const el = await mount(googleFlow({ redirect_url: "https://board.acme.example.com/google/callback", redirect_via: "callback" }), "https://board.acme.example.com", noApp);
    const connect = card(el, "Connect");
    const shown = visible(connect!);
    expect(shown).toContain("comes back to this board");
    expect(shown).not.toContain("page that can't load");
  });

  it("keeps the paste-back warning on the Desktop path (no board callback in the flow's redirect)", async () => {
    // The organisation's Desktop app: its redirect is loopback (`redirect_via: "loopback"`), and this browser is not the board's loopback.
    const el = await mount(googleFlow({ redirect_url: "http://localhost:3121/google/callback", redirect_via: "loopback" }), "https://board.acme.example.com", withOrg);
    const connect = card(el, "Connect Google");
    const shown = visible(connect!);
    expect(shown).toContain("page that can't load");
    expect(shown).toContain("paste it into the box");
    expect(shown).not.toContain("comes back to this board");
  });
});
