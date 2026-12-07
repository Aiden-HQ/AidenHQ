// Settings on the kernel's revision API (SettingsView and its cards): a draft saves once on each row's revision, with a
// receipt and Undo; a stale base shows what is there now and keeps the draft; a host setting says Applying until it is
// applied; autonomy and the model provider save and undo the same way. The kernel is a small fake with real revisions.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache } from "../src/cache";
import { resetEventsForTest } from "../src/events";
import { SettingsView } from "../src/Settings";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static last: FakeEventSource | undefined;
  static readonly CLOSED = 2;
  readyState = 1;
  onerror: (() => void) | null = null;
  readonly listeners = new Map<string, Set<(e: { data: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, h: (e: { data: string }) => void) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(h);
  }
  emit(name: string) {
    for (const h of this.listeners.get(name) ?? []) h({ data: "{}" });
  }
  close() {}
}

type Decl = Record<string, unknown>;
interface Row { key: string; subject: { kind: "setting"; key: string }; value: unknown; default?: unknown; rev: number; overridden: boolean; decl: Decl; active: boolean; host?: string }
const row = (key: string, value: unknown, decl: Decl, extra: Partial<Row> = {}): Row => ({ key: `setting:${key}`, subject: { kind: "setting", key }, value, rev: 1, overridden: false, decl, active: true, ...extra });
const SPEND_TASKS = [
  { task: { id: "t-1", identifier: "WOR-1", title: "Rebuild the digest" }, spent: 18.5 },
  { task: { id: "t-2", identifier: "WOR-2", title: "Triage the inbox" }, spent: 4 },
];
const body = (data: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });

const provider = (id: string, label: string, state: string, terms: string, action?: { kind: string; label: string }) => ({ id, label, terms, connection: id, account: state === "connected" ? `${id}@example.com` : null, view: { state, label: state === "connected" ? "Connected" : "Not connected", ...(action ? { action } : {}) } });

/** What the updater reports: the test moves it as an update lands or fails. */
const updater: { status: { running: string; available: { release: string; notes: string[] } | null; phase: string; settled: boolean; error: string | null } } = { status: { running: "core-2026.12.01", available: { release: "core-2026.12.05", notes: ["Faster boards"] }, phase: "good", settled: true, error: null } };

/** The kernel: settings rows with revisions (stale bases refused, Undo restoring), the session, the board and the connections. */
function kernel(initial: Row[], opts: { providers?: ReturnType<typeof provider>[] } = {}) {
  const rows = new Map(initial.map((r) => [r.key, structuredClone(r)]));
  const history: { id: string; changes: { key: string; before: unknown }[] }[] = [];
  const sent: { path: string; method: string; body: any }[] = [];
  let n = 0;
  const touch = (key: string, value: unknown) => {
    const r = rows.get(key)!;
    r.value = value;
    r.rev += 1;
  };
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const b = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method, body: b });
    if (path === "/api/models") return body({ provider: String(rows.get("setting:model_provider")?.value ?? "openrouter"), models: ["or-model", "gpt-model"].map((id) => ({ id, name: id, in: 1, cachedIn: 0.1, out: 2, output: 8000, context: 128000, created: "2026-11-01T00:00:00Z", tools: true, reasoning: false })) });
    if (path.startsWith("/api/settings?")) return body(path.includes("scope=core") ? { rows: [...rows.values()], revisions: history.map((h) => ({ id: h.id, seq: 1, by: { kind: "user", name: "You" }, via: "board", undoes: null, hostState: null, at: "2026-12-07T08:00:00Z", changes: h.changes.map((c) => ({ subject: c.key, before: c.before, after: rows.get(c.key)!.value })) })) } : { rows: [], revisions: [] });
    if (path === "/api/settings" && method === "POST") {
      const changes = b.changes as { subject: { key: string }; value: unknown; base: number }[];
      for (const c of changes) {
        const r = rows.get(`setting:${c.subject.key}`)!;
        if (c.base !== r.rev) return body({ code: "stale_base", why: "changed elsewhere", subject: r.key, value: r.value, rev: r.rev }, 409);
      }
      const id = `rev-${++n}`;
      history.unshift({ id, changes: changes.map((c) => ({ key: `setting:${c.subject.key}`, before: rows.get(`setting:${c.subject.key}`)!.value })) });
      for (const c of changes) touch(`setting:${c.subject.key}`, c.value);
      return body({ revision: id, rev: {} });
    }
    if (path === "/api/settings/undo") {
      const h = history.find((x) => x.id === b.revision)!;
      for (const c of h.changes) touch(c.key, c.before);
      return body({ revision: `undo-${++n}`, rev: {} });
    }
    if (path === "/api/models/providers/openrouter/key" && method === "POST") return body({ state: "connected" });
    if (path === "/api/skills") return body({ skills: [{ id: "brand.kit", summary: "Our brand kit." }, { id: "brand.voice", summary: "Write like us." }] });
    if (path === "/api/settings/updates/status") return body(updater.status);
    if (path === "/api/settings/updates/now" && method === "POST") return body({ said: "updating to core-2026.12.05" });
    if (path === "/api/settings/updates/refused") return body(null);
    if (path === "/api/session") return body({ user: "u1", name: "Alex", role: "owner", ready: true, login: "password" });
    if (path === "/api/board") return body({ assignees: [{ key: "iris", kind: "agent", name: "Iris", model: "deepseek/flash" }], timezone: "UTC", spend: { day: { spent: 3.42, cap: 50 }, month: { spent: 80, cap: 1000 }, task: { cap: 20, tasks: SPEND_TASKS } } });
    if (path === "/api/connections") return body({ tiles: [], added: [], organisations: [], model: { active: String(rows.get("setting:model_provider")?.value ?? "openrouter"), providers: opts.providers ?? [] } });
    return body({ code: "not_found", why: "no route" }, 404);
  });
  return { rows, sent, fetch, touch, posts: () => sent.filter((s) => s.method === "POST" && s.path === "/api/settings") };
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  resetEventsForTest();
  unstubAllGlobals();
  clearCache();
});
const wait = (ms = 25) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await wait(); };

async function mount(k: ReturnType<typeof kernel>, cat: string) {
  stubGlobal("fetch", k.fetch);
  stubGlobal("EventSource", FakeEventSource);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SettingsView, { cat: cat as never, mobile: false, go: () => {}, onSignIn: () => {} })));
  await settle();
  return el;
}
const typeInto = async (input: HTMLInputElement, v: string) => {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const button = (el: HTMLElement, text: string | RegExp) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof text === "string" ? b.textContent === text : text.test(b.textContent ?? "")));
const click = async (b: HTMLButtonElement | undefined) => { expect(b).toBeDefined(); await act(async () => void b!.click()); await settle(3); };

const SPEND = [
  row("spend_day_usd", 50, { title: "Daily spend limit", type: "number", min: 0, max: 100000, exclusiveMin: true }, { default: 50 }),
  row("spend_month_usd", 1000, { title: "Monthly spend limit", type: "number", min: 0, exclusiveMin: true }, { default: 1000 }),
  row("task_usd", 20, { title: "Per-task spend limit", type: "number", min: 0, exclusiveMin: true }, { default: 20 }),
];
const AUTONOMY = row("autonomy", "full", { title: "Autonomy", values: ["off", "tier0", "full"] }, { default: "full" });

describe("Settings", () => {
  it("shows what has been used beside each limit, and refuses a number outside its bounds before Save", async () => {
    const el = await mount(kernel(SPEND), "spend");
    expect(el.textContent).toContain("$3.42 spent today");
    expect(el.textContent).toContain("$80 spent this month");
    // The per-task limit lists the open tasks that spent most toward it, each against the cap.
    expect(el.querySelectorAll("[aria-label='Open tasks by spend'] li")).toHaveLength(2);
    expect(el.textContent).toContain("Rebuild the digest");
    expect(el.textContent).toContain("$18.50 of $20");
    expect(el.querySelector("a[href='#/t/t-1']")).not.toBeNull();
    expect(el.querySelector("[role=meter][aria-label^='Triage the inbox']")).not.toBeNull();
    const day = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    await typeInto(day, "-5");
    expect(el.querySelector(".st-set-note")?.textContent).toContain("Needs a number above 0");
    expect(button(el, "Save")!.disabled).toBe(true);
  });

  it("stale save shows the newer value and keeps the draft", async () => {
    const k = kernel(SPEND);
    const el = await mount(k, "spend");
    const day = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    await typeInto(day, "80");
    // Someone else saves the same limit while this draft is open.
    k.touch("setting:spend_day_usd", 120);
    await click(button(el, "Save"));
    expect(el.querySelector(".st-bar")?.textContent).toContain("Changed elsewhere");
    expect(el.textContent).toContain("Changed elsewhere: 120");
    expect(day.value).toBe("80");
    expect(button(el, "Use 120")).toBeDefined();
    // Keep mine: saved again on the revision that is there now.
    await click(button(el, "Keep mine"));
    const last = k.posts().at(-1)!.body.changes[0];
    expect(last).toMatchObject({ value: 80, base: 2 });
    expect(k.rows.get("setting:spend_day_usd")!.value).toBe(80);
    expect(el.querySelector(".st-receipt")?.textContent).toContain("Saved");
  });

  it("stale save: Use <theirs> drops the draft and takes the current value", async () => {
    const k = kernel(SPEND);
    const el = await mount(k, "spend");
    const day = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    await typeInto(day, "80");
    k.touch("setting:spend_day_usd", 120);
    await click(button(el, "Save"));
    await click(button(el, "Use 120"));
    expect(el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!.value).toBe("120");
    expect(el.querySelector(".st-bar")).toBeNull();
  });

  it("a refetch while a draft is open leaves the draft and its base alone", async () => {
    const k = kernel(SPEND);
    const el = await mount(k, "spend");
    const day = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    await typeInto(day, "80");
    k.touch("setting:spend_day_usd", 120);
    await act(async () => FakeEventSource.last!.emit("settings"));
    await wait(400);
    await settle(3);
    expect(day.value).toBe("80");
    await click(button(el, "Save"));
    // The base was the revision the draft started from, so the move in between is still caught.
    expect(el.textContent).toContain("Changed elsewhere: 120");
  });

  it("Undo after Save restores the old value", async () => {
    const k = kernel(SPEND);
    const el = await mount(k, "spend");
    const day = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    await typeInto(day, "75");
    expect(el.querySelector(".st-bar")?.textContent).toContain("1 change");
    await click(button(el, "Save"));
    expect(k.rows.get("setting:spend_day_usd")!.value).toBe(75);
    expect(k.posts()[0]!.body.changes).toEqual([{ subject: { kind: "setting", key: "spend_day_usd" }, value: 75, base: 1 }]);
    expect(el.querySelector(".st-receipt")?.textContent).toContain("Daily spend limit: 50 → 75");
    await click(button(el, "Undo"));
    expect(k.sent.some((s) => s.path === "/api/settings/undo")).toBe(true);
    expect(k.rows.get("setting:spend_day_usd")!.value).toBe(50);
    expect(el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!.value).toBe("50");
    expect(el.querySelector(".st-receipt")).toBeNull();
  });

  it("a host setting reads Applying until applied, and waiting with no updater", async () => {
    const tz = row("timezone", "Europe/London", { title: "Timezone", apply: "host", required: true }, { host: "pending" });
    const k = kernel([row("owner_name", "Alex", { title: "Your name", required: true }), row("owner_email", "alex@example.com", { title: "Board sign-in email" }), tz, row("time_format", "12h", { title: "Time format", values: ["12h", "24h"] })]);
    const el = await mount(k, "general");
    expect(el.textContent).toContain("Applying…");
    k.rows.get("setting:timezone")!.host = "applied";
    await act(async () => FakeEventSource.last!.emit("settings"));
    await wait(400);
    await settle(3);
    expect(el.textContent).not.toContain("Applying");
    k.rows.get("setting:timezone")!.host = "waiting_updater";
    await act(async () => FakeEventSource.last!.emit("settings"));
    await wait(400);
    await settle(3);
    expect(el.textContent).toContain("Saved. Applies when the updater is running.");
    k.rows.get("setting:timezone")!.host = "failed";
    (k.rows.get("setting:timezone") as Row & { hostDetail?: string }).hostDetail = "systemd refused: unit not found";
    await act(async () => FakeEventSource.last!.emit("settings"));
    await wait(400);
    await settle(3);
    expect(el.textContent).toContain("The host couldn't apply this change: systemd refused: unit not found");
  });

  it("Updates shows what runs and what is available, and Update now asks the updater", async () => {
    const k = kernel([row("auto_update", "off", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]);
    const el = await mount(k, "updates");
    expect(el.textContent).toContain("core-2026.12.01");
    expect(el.textContent).toContain("core-2026.12.05 is available: Faster boards.");
    await click(button(el, "Update now"));
    expect(k.sent.filter((s) => s.method === "POST" && s.path === "/api/settings/updates/now")).toHaveLength(1);
    expect(el.textContent).toContain("updating to core-2026.12.05");
  });

  it("Update now keeps reading the updater until the release changes or it fails, then says the outcome", async () => {
    updater.status = { running: "core-2026.12.01", available: { release: "core-2026.12.05", notes: [] }, phase: "good", settled: true, error: null };
    const k = kernel([row("auto_update", "on", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]);
    const el = await mount(k, "updates");
    await click(button(el, "Update now"));
    expect(el.textContent).toContain("updating to core-2026.12.05");
    // The run is under way (the release name already moved): the acknowledgment stays until it settles.
    updater.status = { running: "core-2026.12.05", available: null, phase: "reopening", settled: false, error: null };
    await wait(4_400);
    await settle(2);
    expect(el.textContent).toContain("updating to core-2026.12.05");
    // It settles: the next read shows the outcome and the acknowledgment gives way to it.
    updater.status = { running: "core-2026.12.05", available: null, phase: "good", settled: true, error: null };
    await wait(4_400);
    await settle(2);
    expect(el.textContent).toContain("core-2026.12.05");
    expect(el.textContent).not.toContain("updating to");
    expect(el.textContent).toContain("You are up to date.");
  }, 25_000);

  it("Skills saves the every-agent list on its revision, and a skill whose module is gone stays listed to take off", async () => {
    const k = kernel([row("agent_skills_all", ["brand.kit", "old.skill"], { title: "Skills every agent gets", type: "array" }, { default: [] })]);
    const el = await mount(k, "skills");
    const boxes = [...el.querySelectorAll<HTMLInputElement>(".st-skills input")];
    expect(boxes.map((b) => b.checked)).toEqual([true, false, true]);
    expect(el.textContent).toContain("old.skill");
    await act(async () => void boxes[1]!.click());
    await act(async () => void boxes[2]!.click());
    await click(button(el, "Save"));
    expect(k.posts()[0]!.body.changes).toEqual([{ subject: { kind: "setting", key: "agent_skills_all" }, value: ["brand.kit", "brand.voice"], base: 1 }]);
  });

  it("autonomy saves and undoes from Settings", async () => {
    const k = kernel([AUTONOMY]);
    const el = await mount(k, "autonomy");
    const labels = [...el.querySelectorAll(".ui-seg button")].map((b) => b.textContent);
    expect(labels).toEqual(["Off", "Safe writes only", "Full"]);
    await click(button(el, "Safe writes only"));
    expect(el.querySelector(".st-bar")?.textContent).toContain("Autonomy: Full → Safe writes only");
    await click(button(el, "Save"));
    expect(k.posts()[0]!.body.changes[0]).toMatchObject({ subject: { kind: "setting", key: "autonomy" }, value: "tier0", base: 1 });
    expect(k.rows.get("setting:autonomy")!.value).toBe("tier0");
    await click(button(el, "Undo"));
    expect(k.rows.get("setting:autonomy")!.value).toBe("full");
    expect(button(el, "Full")!.getAttribute("aria-pressed")).toBe("true");
  });
});

const MODEL = [row("model_provider", "openrouter", { title: "Model provider", values: ["openrouter", "chatgpt", "claude"] }, { default: "openrouter" }), row("model_picks", {}, { title: "Model picks", type: "object" }, { default: {} })];
const PROVIDERS = [
  provider("openrouter", "OpenRouter", "connected", "Your data stays with OpenRouter's zero-retention routes."),
  provider("chatgpt", "ChatGPT", "connected", "Runs on your ChatGPT plan."),
  provider("claude", "Claude", "not_connected", "Runs on your Claude plan.", { kind: "connect", label: "Connect" }),
];

describe("Model and provider", () => {
  it("the provider choice offers only connected providers, shows each one's terms, and links to Connect for the rest", async () => {
    const el = await mount(kernel(MODEL, { providers: PROVIDERS }), "model");
    expect(el.textContent).toContain("Runs on your ChatGPT plan.");
    expect(el.textContent).toContain("Runs on your Claude plan.");
    expect(el.textContent).toContain("Your data stays with OpenRouter's zero-retention routes.");
    expect(el.querySelector("[aria-label='Use ChatGPT']")).not.toBeNull();
    expect(el.querySelector("[aria-label='Use Claude']")).toBeNull();
    const claude = [...el.querySelectorAll(".mp-provider")].find((li) => li.textContent?.includes("Claude"))!;
    expect(claude.querySelector("button")?.textContent).toBe("Connect");
  });

  it("with nothing connected, the banner holds the one primary Connect, the first provider's, and the rows' are secondary", async () => {
    const none = [provider("chatgpt", "ChatGPT", "not_connected", "Runs on your ChatGPT plan.", { kind: "connect", label: "Connect" }), provider("claude", "Claude", "not_connected", "Runs on your Claude plan.", { kind: "connect", label: "Connect" })];
    const k = kernel(MODEL, { providers: none });
    const el = await mount(k, "model");
    const banner = el.querySelector(".ui-banner")!;
    expect(banner.textContent).toContain("No model is connected yet");
    const connect = banner.querySelector("button") as HTMLButtonElement;
    expect(connect.textContent).toBe("Connect");
    expect(connect.classList.contains("primary")).toBe(true);
    expect(connect.disabled).toBe(false);
    expect([...el.querySelectorAll(".mp-provider button")].some((b) => b.classList.contains("primary"))).toBe(false);
    await click(connect);
    expect(k.sent.some((x) => x.path.startsWith("/api/connections/chatgpt/connect"))).toBe(true);
  });

  it("with no provider listed, the banner says so in one line and offers no Connect", async () => {
    const el = await mount(kernel(MODEL, { providers: [] }), "model");
    const banner = el.querySelector(".ui-banner")!;
    expect(banner.querySelector("button")).toBeNull();
    expect(banner.textContent).toBe("No model provider is available on this server yet. Add a provider key in Connections.");
    expect(banner.querySelector("a")!.getAttribute("href")).toBe("#/connections");
    expect(el.textContent).not.toContain("Models on");
  });

  /** Opens a role's model picker, searches and picks a model from the catalog. */
  const pickModel = async (el: HTMLElement, label: string, id: string) => {
    await click(el.querySelector<HTMLButtonElement>(`button[aria-label^='${label}']`)!);
    await typeInto(document.querySelector<HTMLInputElement>("input[role=combobox]")!, id);
    await click([...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => (o.title + o.textContent).includes(id)) as HTMLButtonElement);
  };

  it("switching provider keeps each provider's picks", async () => {
    const k = kernel(MODEL, { providers: PROVIDERS });
    const el = await mount(k, "model");
    await pickModel(el, "Agents model", "or-model");
    await click(button(el, "Save"));
    expect(k.posts().at(-1)!.body.changes[0].value).toEqual({ openrouter: { default: "or-model" } });
    // Switch to ChatGPT and pick there: OpenRouter's pick rides along.
    await click(el.querySelector<HTMLButtonElement>("[aria-label='Use ChatGPT']")!);
    await click(button(el, "Save"));
    expect(k.rows.get("setting:model_provider")!.value).toBe("chatgpt");
    expect(el.querySelector<HTMLButtonElement>("button[aria-label^='Agents model']")!.textContent).toContain("The provider's default");
    await pickModel(el, "Agents model", "gpt-model");
    await click(button(el, "Save"));
    expect(k.posts().at(-1)!.body.changes[0].value).toEqual({ openrouter: { default: "or-model" }, chatgpt: { default: "gpt-model" } });
  });

  it("saves the OpenRouter key through the provider's key route and reads the connections again", async () => {
    const k = kernel(MODEL, { providers: PROVIDERS });
    const el = await mount(k, "model");
    await click(button(el, "Change key"));
    await typeInto(el.querySelector<HTMLInputElement>("input[aria-label='OpenRouter key']")!, "sk-or-1");
    const before = k.sent.filter((x) => x.path === "/api/connections").length;
    await click(button(el, "Save key"));
    expect(k.sent.find((x) => x.path === "/api/models/providers/openrouter/key")!.body).toEqual({ key: "sk-or-1" });
    expect(k.sent.some((x) => x.path === "/api/secrets")).toBe(false);
    expect(k.sent.filter((x) => x.path === "/api/connections").length).toBeGreaterThan(before);
  });
});
