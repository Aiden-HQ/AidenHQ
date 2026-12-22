// Settings on the kernel's revision API (SettingsView and its cards): a draft saves once on each row's revision, with a
// receipt and Undo; a stale base shows what is there now and keeps the draft; a host setting says Applying until it is
// applied; autonomy and the model provider save and undo the same way. The kernel is a small fake with real revisions.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { clearCache } from "../src/cache";
import { resetEventsForTest } from "../src/events";
import { SettingsView } from "../src/Settings";
import { stubGlobal } from "./stubs";
import { fakeEvents, mountNode, typeInto } from "./render";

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
type Status = { running: string; available: { release: string; notes: string[]; compare: string } | null; phase: string; settled: boolean; error: string | null; auto: boolean; timezone: string; window: { from: number; to: number }; last: { release: string; outcome: "installed" | "failed"; at: string | null; why: string | null } | null };
const COMPARE = "https://github.com/Aiden-HQ/AidenHQ/compare/aaa...bbb";
const status = (o: Partial<Status>): Status => ({ running: "core-2026.12.01", available: { release: "core-2026.12.05", notes: ["Faster boards"], compare: COMPARE }, phase: "good", settled: true, error: null, auto: true, timezone: "Asia/Dubai", window: { from: 2, to: 5 }, last: null, ...o });
const updater: { status: Status } = { status: status({}) };

/** The kernel: settings rows with revisions (stale bases refused, Undo restoring), the session, the board and the connections. */
function kernel(initial: Row[], opts: { providers?: ReturnType<typeof provider>[]; worked?: boolean } = {}) {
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
    if (path === "/api/notify/channels") return body({ channels: [{ module: "slack", up: true }, { module: "channel-telegram", up: false }] });
    if (path === "/api/session") return body({ user: "u1", name: "Alex", role: "owner", ready: true, login: "password" });
    if (path === "/api/board") return body({ assignees: [{ key: "iris", kind: "agent", name: "Iris", model: "deepseek/flash" }], timezone: "UTC", spend: { day: { spent: 3.42, billed: 3.42, cap: 50 }, month: { spent: 80, cap: 1000 }, task: { cap: 20, tasks: SPEND_TASKS } } });
    if (path === "/api/connections") return body({ tiles: [], added: [], organisations: [], model: { active: String(rows.get("setting:model_provider")?.value ?? "openrouter"), worked: opts.worked ?? true, providers: opts.providers ?? [] } });
    return body({ code: "not_found", why: "no route" }, 404);
  });
  return { rows, sent, fetch, touch, posts: () => sent.filter((s) => s.method === "POST" && s.path === "/api/settings") };
}

const wait = (ms = 25) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await wait(); };

async function mount(k: ReturnType<typeof kernel>, cat: string) {
  stubGlobal("fetch", k.fetch);
  fakeEvents();
  const el = await mountNode(createElement(SettingsView, { cat: cat as never }));
  await settle();
  return el;
}
const button = (el: HTMLElement, text: string | RegExp) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof text === "string" ? b.textContent === text : text.test(b.textContent ?? "")));
const click = async (b: HTMLButtonElement | undefined) => { expect(b).toBeDefined(); await act(async () => void b!.click()); await settle(3); };

const SPEND = [
  row("spend_day_usd", 50, { title: "Daily spend limit", type: "number", min: 0, max: 100000, exclusiveMin: true }, { default: 50 }),
  row("spend_month_usd", 1000, { title: "Monthly spend limit", type: "number", min: 0, exclusiveMin: true }, { default: 1000 }),
  row("task_usd", 20, { title: "Per-task spend limit", type: "number", min: 0, exclusiveMin: true }, { default: 20 }),
];

describe("Settings", () => {
  it("shows what has been used beside each limit, and refuses a number outside its bounds before Save", async () => {
    const el = await mount(kernel(SPEND), "spend");
    expect(el.textContent).toContain("$3.42 spent today");
    expect(el.textContent).toContain("$80.00 spent this month");
    // The per-task limit lists the open tasks that spent most toward it, each against the cap.
    expect(el.querySelectorAll("[aria-label='Open tasks by spend'] li")).toHaveLength(2);
    expect(el.textContent).toContain("Rebuild the digest");
    expect(el.textContent).toContain("$18.50 of $20.00");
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

  it("Updates shows what runs and what is available, and Update now asks the updater", async () => {
    const k = kernel([row("auto_update", "off", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]);
    const el = await mount(k, "updates");
    expect(el.textContent).toContain("core-2026.12.01");
    expect(el.textContent).toContain("core-2026.12.05 is available: Faster boards.");
    await click(button(el, "Update now"));
    expect(k.sent.filter((s) => s.method === "POST" && s.path === "/api/settings/updates/now")).toHaveLength(1);
    expect(el.textContent).toContain("updating to core-2026.12.05");
  });

  it("Updates says when the update installs, links every change since the running release and tells the last update", async () => {
    updater.status = status({ last: { release: "core-2026.12.01", outcome: "installed", at: "2026-12-01T22:00:00Z", why: null } });
    const el = await mount(kernel([row("auto_update", "on", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]), "updates");
    expect(el.textContent).toMatch(/it installs overnight between 2:00.?AM and 5:00.?AM \(Asia\/Dubai\)/);
    expect(el.querySelector<HTMLAnchorElement>('a[href="' + COMPARE + '"]')?.textContent).toBe("Every change since core-2026.12.01");
    expect(el.textContent).toContain("core-2026.12.01 installed");
    updater.status = status({ auto: false, last: { release: "core-2026.12.05", outcome: "failed", at: null, why: "the health check failed" } });
    const off = await mount(kernel([row("auto_update", "off", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]), "updates");
    expect(off.textContent).toContain("Automatic updates are off: install it when you are ready.");
    expect(off.textContent).toContain("core-2026.12.05 did not finish installing: the health check failed");
    updater.status = status({});
  });

  it("Notifications marks each channel set up or not from the kernel's read", async () => {
    const el = await mount(kernel([row("channels", ["slack", "channel-telegram"], { title: "Channels", type: "array" }, { default: ["slack"] })]), "notifications");
    const lines = [...el.querySelectorAll(".st-order li")].map((li) => li.textContent ?? "");
    expect(lines[0]).toContain("set up");
    expect(lines[0]).not.toContain("not set up");
    expect(lines[1]).toContain("not set up");
  });

  it("Update now keeps reading the updater until the release changes or it fails, then says the outcome", async () => {
    updater.status = status({ available: { release: "core-2026.12.05", notes: [], compare: COMPARE } });
    const k = kernel([row("auto_update", "on", { title: "Install updates automatically", values: ["on", "off"] }, { default: "on" })]);
    const el = await mount(k, "updates");
    await click(button(el, "Update now"));
    expect(el.textContent).toContain("updating to core-2026.12.05");
    // The run is under way (the release name already moved): the acknowledgment stays until it settles.
    updater.status = status({ running: "core-2026.12.05", available: null, phase: "reopening", settled: false });
    await wait(4_400);
    await settle(2);
    expect(el.textContent).toContain("updating to core-2026.12.05");
    // It settles: the next read shows the outcome and the acknowledgment gives way to it.
    updater.status = status({ running: "core-2026.12.05", available: null });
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

  it("until a provider has worked, shows what each needs, one primary Connect, and no model picks", async () => {
    const none = PROVIDERS.map((t) => provider(t.id, t.label, "not_connected", t.terms, { kind: "connect", label: "Connect" }));
    const el = await mount(kernel(MODEL, { providers: none, worked: false }), "model");
    expect(el.textContent).toContain("Needs an API key; you pay for what you use.");
    expect(el.textContent).toContain("Sign in with your Claude plan.");
    expect(el.textContent).not.toContain("In use");
    expect(el.textContent).not.toContain("Models on");
    const connects = [...el.querySelectorAll("button")].filter((b) => b.textContent === "Connect");
    expect(connects).toHaveLength(3);
    expect(connects.filter((b) => b.className.includes("primary"))).toEqual([connects[0]!]);
  });

  it("keeps Disconnect off the provider the workspace still runs on, whatever is picked but unsaved", async () => {
    const running = [row("model_provider", "chatgpt", { title: "Model provider", values: ["openrouter", "chatgpt", "claude"] }, { default: "openrouter" }), MODEL[1]!];
    const el = await mount(kernel(running, { providers: PROVIDERS }), "model");
    const chatgpt = () => [...el.querySelectorAll(".mp-provider")].find((li) => li.textContent?.includes("ChatGPT"))!;
    expect([...chatgpt().querySelectorAll("button")].some((b) => b.textContent === "Disconnect")).toBe(false);
    await click(el.querySelector<HTMLButtonElement>("[aria-label='Use OpenRouter']") ?? undefined);
    expect([...chatgpt().querySelectorAll("button")].some((b) => b.textContent === "Disconnect")).toBe(false);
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

  it("saves a role's model pick in the kernel's { model, effort } shape", async () => {
    const k = kernel(MODEL, { providers: PROVIDERS });
    const el = await mount(k, "model");
    const trigger = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label")?.startsWith("Vision model:"));
    await click(trigger);
    const list = el.querySelector<HTMLElement>('[role="listbox"][aria-label="Vision model"]');
    const pick = [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find((o) => o.textContent?.includes("or-model"));
    expect(pick).toBeDefined();
    await act(async () => pick!.click());
    await settle(3);
    await click(button(el, "Save"));
    expect(k.posts()[0]!.body.changes).toEqual([{ subject: { kind: "setting", key: "model_picks" }, value: { openrouter: { vision: { model: "or-model" } } }, base: 1 }]);
  });
});

describe("a map setting edited as text", () => {
  it("refuses Save while the text is not valid JSON, and sends the text once it is", async () => {
    const { SettingsCard } = await import("../src/SettingsForm");
    const r = row("labels_map", { a: "1" }, { title: "Label map", type: "object" });
    const posts: unknown[] = [];
    stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return body({ revision: "r1", rev: {} });
    }));
    stubGlobal("EventSource", class { addEventListener() {} close() {} });
    const el = await mountNode(createElement(SettingsCard, { rows: [r as never], reload: async () => {} }));
    const box = el.querySelector<HTMLTextAreaElement>("textarea[aria-label='Label map']")!;
    const save = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")!;
    await typeInto(box, '{"a": "2"}');
    expect(save().disabled).toBe(false);
    await typeInto(box, '{"a": "2"');
    expect(save().disabled).toBe(true);
    expect(el.textContent).toContain("Needs valid JSON");
    await typeInto(box, '{"a": "3"}');
    await act(async () => save().click());
    await settle();
    expect(posts).toEqual([{ changes: [{ subject: { kind: "setting", key: "labels_map" }, value: { a: "3" }, base: 1 }] }]);
  });
});
