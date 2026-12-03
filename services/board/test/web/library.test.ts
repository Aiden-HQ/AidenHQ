// The Library page (web/src/Library.tsx): a community recipe that can post as the owner warns first and installs only after
// the owner ticks the box, against the digest of the plan they read (a moved plan, 409, is read again); a recipe whose
// connection is missing offers "Connect <it> first" with the way back.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LibraryView } from "../../web/src/Library";
import { forgetFlows } from "../../web/src/SetupButton";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const recipe = (name: string, over: Record<string, unknown> = {}) => ({
  name, id: name, browse: false, description: `${name} description`, marketplace: "aidenhq", tier: "official", installed: false, kind: "recipe", group: "code",
  sample: "3 PRs need you.", schedule: "every weekday at 8:30", needs: [{ module: "github", optional: false, connected: true }], ...over,
});
const rows = [
  recipe("pr-digest"),
  recipe("competitor-watch", { id: "competitor-watch@library", marketplace: "library", tier: "community", author: "marta-k", group: "week", needs: [{ module: "slack", optional: false, connected: true }] }),
  recipe("inbox-zero", { needs: [{ module: "google", optional: false, connected: false }] }),
  recipe("topic-watch"),
];
const TOPICS = { key: "topics", title: "Topics to watch", help: "", required: true, type: "list" };
const plan = (digest: string) => ({
  entry: "competitor-watch@library", digest, tuple: { url: "https://github.com/marta-k/competitor-watch.git", path: "", sha: "0123456789abcdef0123456789abcdef01234567" },
  authority: { lines: [{ text: "Posts messages to a Slack channel as you.", class: "serious" }, { text: "Messages you in Telegram.", class: "plain" }], agents: [], services: [], secrets: [], writes: [], routines: [] },
  settingsNeeded: [],
});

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
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

async function mount(entry?: string, onInstall: (body: { entry: string; digest: string; settings?: unknown }) => unknown = () => json({ change: { identifier: "WOR-950", record: "k-1", tier: 1, state: "review" } })) {
  const sent: { path: string; body?: { entry: string; digest: string; settings?: unknown } }[] = [];
  let digest = "d1";
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ path, body });
    if (path.startsWith("/api/modules/browse")) return json({ modules: rows });
    if (path === "/api/setup-flows") return json({ flows: [{ module: "github", title: "GitHub", done: true }, { module: "google", title: "Google", done: false }], board_url: "http://localhost:3121" });
    if (path.startsWith("/api/library/plan?entry=topic-watch")) return json(path.includes("settings=") ? { ...plan("t1"), entry: "topic-watch", settingsNeeded: [TOPICS] } : { entry: "topic-watch", needsSettings: true, settingsNeeded: [TOPICS] });
    if (path.startsWith("/api/library/plan")) return json(plan(digest));
    if (path === "/api/library/install") { const r = onInstall(body); if ((r as { status?: number }).status === 409) digest = "d2"; return r; }
    return json({ error: `no route ${path}` }, 404);
  }));
  stubGlobal("EventSource", class { addEventListener() {} close() {} });
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(LibraryView, { onSignIn: () => {}, entry })));
  await settle();
  return { el, sent };
}
const dialog = () => document.querySelector("dialog")!;
const installButton = () => [...dialog().querySelectorAll("button")].find((b) => b.textContent === "Install") as HTMLButtonElement;

describe("the Library", () => {
  it("a community recipe that posts as the owner warns, shows the serious row, and installs only once the box is ticked", async () => {
    const { sent } = await mount("competitor-watch@library");
    expect(dialog().textContent).toContain("Not checked by a person at AidenHQ");
    expect(dialog().textContent).toContain("Install only if you trust marta-k");
    expect(dialog().querySelector(".lib-line.serious")?.textContent).toContain("Posts messages to a Slack channel as you.");
    expect(dialog().textContent).toContain("I understand this recipe posts messages to a Slack channel as you.");
    expect(installButton().disabled).toBe(true);
    await act(async () => (dialog().querySelector(".lib-understand input") as HTMLInputElement).click());
    expect(installButton().disabled).toBe(false);
    await act(async () => installButton().click());
    await settle();
    expect(sent.find((s) => s.path === "/api/library/install")?.body).toEqual({ entry: "competitor-watch@library", digest: "d1" });
  });

  it("a plan that moved after the owner looked (409) is read again, the box is cleared and nothing installs until they confirm", async () => {
    const { sent } = await mount("competitor-watch@library", () => json({ error: "the plan moved" }, 409));
    await act(async () => (dialog().querySelector(".lib-understand input") as HTMLInputElement).click());
    await act(async () => installButton().click());
    await settle();
    expect(dialog().textContent).toContain("This changed while you were reading");
    expect(sent.filter((s) => s.path.startsWith("/api/library/plan"))).toHaveLength(2);
    expect((dialog().querySelector(".lib-understand input") as HTMLInputElement).checked).toBe(false);
    expect(installButton().disabled).toBe(true);
  });

  it("a recipe with a required setting asks for it, plans with it, and installs with exactly those settings", async () => {
    const { sent } = await mount("topic-watch");
    const button = (word: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement;
    expect(dialog().textContent).not.toContain("What it can do");
    expect(button("Continue").disabled).toBe(true);
    const input = dialog().querySelector(".lib-settings input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "stablecoins");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Continue").click());
    await settle();
    expect(dialog().textContent).toContain("What it can do");
    await act(async () => installButton().click());
    await settle();
    expect(sent.find((s) => s.path === "/api/library/install")?.body).toEqual({ entry: "topic-watch", digest: "t1", settings: { topics: ["stablecoins"] } });
  });

  it("a recipe whose connection is missing offers Connect it first, with the way back to its dialog", async () => {
    const { el } = await mount();
    const card = [...el.querySelectorAll("article")].find((a) => a.textContent?.includes("Inbox zero"))!;
    const link = card.querySelector("a.btn") as HTMLAnchorElement;
    expect(link.textContent).toBe("Connect Google first");
    expect(link.getAttribute("href")).toBe("#/setup/google?return=library:inbox-zero");
    expect(el.textContent).toContain("Ready to use");
    expect([...el.querySelectorAll("section")].find((s) => s.textContent?.includes("Ready to use"))?.textContent).not.toContain("Inbox zero");
  });

  it("closing the dialog while the install is still being filed leaves the card installing, not an enabled Install", async () => {
    let answer!: (r: unknown) => void;
    const held = new Promise((r) => (answer = r));
    const { el, sent } = await mount(undefined, () => held);
    const card = () => [...el.querySelectorAll("article")].find((a) => a.textContent?.includes("PR digest"))!;
    const action = () => card().querySelector(".ui-tile-action button") as HTMLButtonElement;
    expect(action().textContent).toBe("Install");
    await act(async () => action().click());
    await settle();
    expect(dialog().textContent).toContain("What it can do");
    await act(async () => installButton().click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/library/install")).toHaveLength(1);
    // The request is still out; the owner closes the dialog through its header.
    await act(async () => (dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    await settle();
    expect(action().textContent).toBe("Installing…");
    expect(action().disabled).toBe(true);
    // A second press from the card cannot start another install, even through the dialog it reopens.
    await act(async () => action().click());
    await act(async () => (card().querySelector(".ui-tile-title button") as HTMLButtonElement).click());
    await settle();
    expect(dialog().textContent).toContain("Installing…");
    expect([...dialog().querySelectorAll("button")].some((b) => b.textContent === "Install" && !(b as HTMLButtonElement).disabled)).toBe(false);
    expect(sent.filter((s) => s.path === "/api/library/install")).toHaveLength(1);
    // Filed: the card follows the change, as before.
    await act(async () => { answer(json({ change: { identifier: "WOR-951", record: "k-2", tier: 1, state: "review" } })); });
    await settle();
    expect(action().textContent).toBe("In review");
    expect(sent.filter((s) => s.path === "/api/library/install")).toHaveLength(1);
  });

  it("a failed install hands the card back to an enabled Install", async () => {
    const { el } = await mount(undefined, () => json({ error: "the marketplace is unreachable" }, 502));
    const card = [...el.querySelectorAll("article")].find((a) => a.textContent?.includes("PR digest"))!;
    const action = () => card.querySelector(".ui-tile-action button") as HTMLButtonElement;
    await act(async () => action().click());
    await settle();
    await act(async () => installButton().click());
    await settle();
    expect(dialog().textContent).toContain("the marketplace is unreachable");
    await act(async () => (dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    await settle();
    expect(action().textContent).toBe("Install");
    expect(action().disabled).toBe(false);
  });

  it("a retry filed over a failed install reads as installing, and a reopened dialog keeps the failure it did not see", async () => {
    let attempt = 0;
    let release!: (r: unknown) => void;
    const held = new Promise((r) => (release = r));
    const { el, sent } = await mount(undefined, () => (++attempt === 1 ? json({ error: "the marketplace is unreachable" }, 502) : held));
    const card = () => [...el.querySelectorAll("article")].find((a) => a.textContent?.includes("PR digest"))!;
    const action = () => card().querySelector(".ui-tile-action button") as HTMLButtonElement;
    const closeDialog = async () => act(async () => (dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    await act(async () => action().click());
    await settle();
    await act(async () => installButton().click());
    await settle();
    expect(action().textContent).toBe("Install");
    // Again: the plan is read afresh, then the retry is held while the owner closes the dialog.
    await act(async () => action().click());
    await settle();
    await act(async () => installButton().click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/library/install")).toHaveLength(2);
    await closeDialog();
    expect(action().textContent).toBe("Installing…");
    expect(action().disabled).toBe(true);
    // Reopened while the retry is out: it says installing, not the previous failure with another Try again.
    await act(async () => (card().querySelector(".ui-tile-title button") as HTMLButtonElement).click());
    await settle();
    expect(dialog().textContent).toContain("Installing…");
    expect(dialog().textContent).not.toContain("Try again");
    // The retry fails while the reopened dialog watches: its error is shown here, not lost with the first dialog.
    await act(async () => { release(json({ error: "the marketplace is still unreachable" }, 502)); });
    await settle();
    expect(dialog().textContent).toContain("the marketplace is still unreachable");
    expect(action().textContent).toBe("Install");
  });

  it("a moved plan with required settings is read again with the settings the owner sent, not bare", async () => {
    const { sent } = await mount("topic-watch", () => json({ error: "the plan moved" }, 409));
    const button = (word: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement;
    const input = dialog().querySelector(".lib-settings input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "stablecoins");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Continue").click());
    await settle();
    expect(dialog().textContent).toContain("What it can do");
    await act(async () => installButton().click());
    await settle();
    expect(dialog().textContent).toContain("This changed while you were reading");
    // Read again with the typed setting: the new plan, not the settings prompt again.
    const replanned = sent.filter((s) => s.path.startsWith("/api/library/plan?entry=topic-watch") && s.path.includes("settings="));
    expect(replanned.at(-1)?.path).toContain(encodeURIComponent(JSON.stringify({ topics: ["stablecoins"] })));
    expect(dialog().textContent).toContain("What it can do");
  });

  it("one entry's moved plan does not re-read another entry's dialog or lose its ticked box", async () => {
    let release!: (r: unknown) => void;
    const held = new Promise((r) => (release = r));
    const { el, sent } = await mount(undefined, (body) => (body.entry === "pr-digest" ? held : json({ change: { identifier: "WOR-952", record: "k-3", tier: 1, state: "review" } })));
    const card = (name: string) => [...el.querySelectorAll("article")].find((a) => a.textContent?.includes(name))!;
    // Entry A's install is filed and its dialog closed.
    await act(async () => (card("PR digest").querySelector(".ui-tile-action button") as HTMLButtonElement).click());
    await settle();
    await act(async () => installButton().click());
    await settle();
    await act(async () => (dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    // Entry B, untouched by A, is being acknowledged.
    await act(async () => (card("Competitor watch").querySelector(".ui-tile-action button") as HTMLButtonElement).click());
    await settle();
    await act(async () => (dialog().querySelector(".lib-understand input") as HTMLInputElement).click());
    const bPlans = () => sent.filter((s) => s.path.startsWith("/api/library/plan?entry=competitor-watch")).length;
    const before = bPlans();
    expect(before).toBeGreaterThan(0);
    // A's request comes back moved: B's plan and box must be as they were.
    await act(async () => { release(json({ error: "the plan moved" }, 409)); });
    await settle();
    expect(bPlans()).toBe(before);
    expect((dialog().querySelector(".lib-understand input") as HTMLInputElement).checked).toBe(true);
    expect(installButton().disabled).toBe(false);
  });

  it("a dialog reopened during filing takes the arriving moved plan's settings, and its types, before re-reading", async () => {
    const NUM = { key: "limit", title: "Limit", help: "", required: true, type: "number" };
    let release!: (r: unknown) => void;
    const held = new Promise((r) => (release = r));
    // The first plan asks for the setting; planned with it, it is ready; the install is held, then moves.
    let digest = "n1";
    const sent: { path: string; body?: unknown }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      sent.push({ path, body });
      if (path.startsWith("/api/modules/browse")) return json({ modules: [recipe("topic-watch")] });
      if (path === "/api/setup-flows") return json({ flows: [], board_url: "http://localhost:3121" });
      if (path.startsWith("/api/library/plan?entry=topic-watch")) return json(path.includes("settings=") ? { ...plan("n1"), entry: "topic-watch", digest, settingsNeeded: [NUM] } : { entry: "topic-watch", needsSettings: true, settingsNeeded: [NUM] });
      if (path === "/api/library/install") return held;
      return json({ error: `no route ${path}` }, 404);
    }));
    stubGlobal("EventSource", class { addEventListener() {} close() {} });
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(LibraryView, { onSignIn: () => {}, entry: "topic-watch" })));
    await settle();
    const button = (word: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement;
    const input = dialog().querySelector(".lib-settings input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "5");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Continue").click());
    await settle();
    await act(async () => installButton().click());
    await settle();
    await act(async () => (dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    // Reopened while the request is out (the card says Installing… and is disabled, so open it from its title); then
    // the request comes back 409.
    await act(async () => ([...el.querySelectorAll("article")].find((a) => a.textContent?.includes("Topic watch"))!.querySelector(".ui-tile-title button") as HTMLButtonElement).click());
    await settle();
    await act(async () => { release(json({ error: "the plan moved" }, 409)); });
    await settle();
    expect(dialog().textContent).toContain("This changed while you were reading");
    expect(dialog().textContent).toContain("What it can do");
    const replanned = sent.filter((s) => s.path.startsWith("/api/library/plan?entry=topic-watch") && s.path.includes("settings=")).at(-1)!;
    expect(decodeURIComponent(replanned.path)).toContain('{"limit":5}');
    expect((dialog().querySelector(".lib-settings input") as HTMLInputElement).value).toBe("5");
  });
});
