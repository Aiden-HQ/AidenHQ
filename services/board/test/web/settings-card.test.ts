// A settings card (web/src/SettingsForm.tsx): editing rows opens one Save/Discard bar, and Save files every change in one request.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingsCard } from "../../web/src/SettingsForm";
import { Changes, ChangesScope } from "../../web/src/settings-ui";
import type { FiledChange, SettingChange, SettingRow } from "../../web/src/types";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Partial<SettingRow>): SettingRow => ({ key: "k", module: "kernel", value: null, set: false, known: true, ...over });
const rows = [
  row({ key: "owner_name", title: "Your name", value: "Alex" }),
  row({ key: "spend_day_usd", title: "Daily spend limit", value: 50, default: 50 }),
  row({ key: "time_format", title: "Time format", value: null, default: "12h", values: ["12h", "24h"] }),
];

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
});

describe("a settings card", () => {
  it("has no bar until a row changes; Save files all the changes at once, Discard drops them", async () => {
    const sent: { path: string; body: unknown }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push({ path, body: JSON.parse(String(init.body)) });
      return { ok: true, status: 200, text: async () => JSON.stringify(path.includes("/changes") ? { changes: [] } : { identifier: "WOR-900" }) };
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ChangesScope, { onSignIn: () => {}, children: createElement(SettingsCard, { rows }) })));
    expect(el.querySelector(".st-bar")).toBeNull();
    // Typing keeps the raw text (a trailing space is not trimmed away), and only a touched row is a change.
    const name = el.querySelector<HTMLInputElement>("input[aria-label='Your name']")!;
    const setName = (v: string) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, v);
    await act(async () => { setName("Alex "); name.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(name.value).toBe("Alex ");
    await act(async () => { setName("Alex"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(el.querySelector(".st-bar")).toBeNull();
    const input = el.querySelector<HTMLInputElement>("input[aria-label='Daily spend limit']")!;
    const set = (v: string) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
    await act(async () => { set("75"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".ui-seg button")].find((b) => b.textContent === "24h")!.click());
    expect(el.querySelector(".st-bar")?.textContent).toContain("2 changes");
    // An emptied number is a problem, not a $0 limit: Save is off.
    await act(async () => { set(""); input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect([...el.querySelectorAll<HTMLButtonElement>(".st-bar button")].find((b) => b.textContent === "Save")!.disabled).toBe(true);
    await act(async () => { set("75"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    // Discard: the draft is gone and so is the bar.
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".st-bar button")].find((b) => b.textContent === "Discard")!.click());
    expect(el.querySelector(".st-bar")).toBeNull();
    expect(input.value).toBe("50");
    await act(async () => { set("75"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".ui-seg button")].find((b) => b.textContent === "24h")!.click());
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".st-bar button")].find((b) => b.textContent === "Save")!.click());
    expect(sent.filter((s) => s.path === "/api/settings/change")).toHaveLength(1);
    expect(sent.find((s) => s.path === "/api/settings/change")!.body).toMatchObject({ changes: [{ kind: "setting", key: "spend_day_usd", value: 75 }, { kind: "setting", key: "time_format", value: "24h" }] });
  });
});

describe("a settings card's entry list", () => {
  const addresses = row({
    key: "google_agent_addresses",
    module: "google",
    title: "Agent email addresses",
    type: "array",
    entry: "address",
    editable: true,
    pattern: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$",
    value: [{ agent: "aria", address: "aria@example.com" }],
    default: [],
  });
  const apps = row({ key: "slack_agent_apps", module: "slack", title: "Agents with their own Slack app", type: "array", entry: "agent", editable: true, pattern: "^[a-z][a-z0-9-]{0,63}$", value: [], default: [] });
  const ships = row({ key: "ship", module: "ship", title: "Ship", value: [{ repo: "acme/api", merge: true }], default: [] });
  // A list with `entry` but no `editable` (maintainer_repos, servers_machines) is still whole configurations: read-only.
  const repos = row({ key: "maintainer_repos", module: "github", title: "Maintained repos", type: "array", entry: "repo", pattern: "^[\\w.-]+/[\\w.-]+$", value: [{ repo: "acme/api" }], default: [] });
  const mount = async (rows: SettingRow[]) => {
    const sent: { path: string; body: { changes: SettingChange[] } }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push({ path, body: JSON.parse(String(init.body)) });
      return { ok: true, status: 200, text: async () => JSON.stringify(path.includes("/changes") ? { changes: [] } : { identifier: "WOR-904" }) };
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ChangesScope, { onSignIn: () => {}, children: createElement(SettingsCard, { rows, agents: ["aria", "eli"] }) })));
    return { el, sent };
  };
  const button = (el: HTMLElement, text: string, where = ".st-bar") => [...el.querySelectorAll<HTMLButtonElement>(`${where} button`)].find((b) => b.textContent === text);
  const type = async (input: HTMLInputElement, v: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
    await act(async () => void input.dispatchEvent(new Event("input", { bubbles: true })));
  };
  it("renders one row per entry, adds and removes rows, and Save files one setting item with the edited list", async () => {
    const { el, sent } = await mount([addresses]);
    // One row per entry, the address as text and the agent as a picker of the board's agents.
    expect(el.querySelectorAll(".st-entry")).toHaveLength(1);
    const address = () => el.querySelector<HTMLInputElement>(".st-entry input[aria-label='Address']")!;
    expect(address().value).toBe("aria@example.com");
    expect([...el.querySelectorAll<HTMLOptionElement>(".st-entry select option")].map((o) => o.value)).toEqual(["", "aria", "eli"]);
    // Add appends an empty row.
    await act(async () => void button(el, "Add entry", ".st-entries")!.click());
    expect(el.querySelectorAll(".st-entry")).toHaveLength(2);
    // Remove drops one.
    await act(async () => void el.querySelectorAll<HTMLButtonElement>(".st-entry-remove")[1]!.click());
    expect(el.querySelectorAll(".st-entry")).toHaveLength(1);
    // An edited entry is a change of its own; a bad address keeps Save off.
    await type(address(), "not-an-address");
    expect(el.textContent).toContain("Needs");
    expect(button(el, "Save")!.disabled).toBe(true);
    await type(address(), "team-aria@example.com");
    await act(async () => void button(el, "Save")!.click());
    const filed = sent.filter((s) => s.path === "/api/settings/change");
    expect(filed).toHaveLength(1);
    expect(filed[0]!.body.changes).toEqual([{ kind: "setting", key: "google_agent_addresses", value: [{ agent: "aria", address: "team-aria@example.com" }] }]);
  });
  it("gives a fresh (empty) list an agent picker and its own field when an entry is added", async () => {
    const { el } = await mount([row({ ...addresses, value: [] })]);
    expect(el.querySelectorAll(".st-entry")).toHaveLength(0);
    await act(async () => void button(el, "Add entry", ".st-entries")!.click());
    expect(el.querySelectorAll(".st-entry input[aria-label='Address']")).toHaveLength(1);
    expect([...el.querySelectorAll<HTMLOptionElement>(".st-entry select option")].map((o) => o.value)).toEqual(["", "aria", "eli"]);
  });
  it("needs an agent on every entry and no address twice", async () => {
    const { el } = await mount([addresses]);
    // A second entry for the same address (a reassignment) would look set up and never get its mail: Save stays off.
    await act(async () => void button(el, "Add entry", ".st-entries")!.click());
    const addressAt = (i: number) => el.querySelectorAll<HTMLInputElement>(".st-entry input[aria-label='Address']")[i]!;
    await type(addressAt(1), "team-aria@example.com");
    // A new entry with no agent holds the save too.
    expect(el.textContent ?? "").toContain("and an agent for each entry");
    expect(button(el, "Save")!.disabled).toBe(true);
    await act(async () => {
      const select = el.querySelectorAll<HTMLSelectElement>(".st-entry select")[1]!;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "eli");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(addressAt(1), "ARIA@example.com");
    expect(el.textContent ?? "").toContain("a different value for each entry");
    expect(button(el, "Save")!.disabled).toBe(true);
    // An apostrophe matches the setting's pattern but the mail feed drops it: refused here, not silently lost.
    await type(addressAt(1), "o'connor@example.com");
    expect(button(el, "Save")!.disabled).toBe(true);
    // A different address for the second agent saves both.
    await type(addressAt(1), "team-aria@example.com");
    expect(button(el, "Save")!.disabled).toBe(false);
  });
  it("drafts an entry's agent field from the picker, keeps unknown keys, and Remove of the last entry saves []", async () => {
    // A hand-written entry with a key this editor does not define stays whole through an edit of its address.
    const handWritten = { ...addresses, value: [{ agent: "aria", address: "aria@example.com", label: "support" }] };
    const { el, sent } = await mount([handWritten]);
    await type(el.querySelector<HTMLInputElement>(".st-entry input[aria-label='Address']")!, "support@example.com");
    await act(async () => {
      const select = el.querySelector<HTMLSelectElement>(".st-entry select")!;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "eli");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => void button(el, "Save")!.click());
    expect(sent.at(-1)!.body.changes).toEqual([{ kind: "setting", key: "google_agent_addresses", value: [{ agent: "eli", address: "support@example.com", label: "support" }] }]);
    act(() => root?.unmount());
    // Remove of the last entry is a change to an empty list.
    const fresh = await mount([addresses]);
    await act(async () => void fresh.el.querySelector<HTMLButtonElement>(".st-entry-remove")!.click());
    expect(fresh.el.querySelectorAll(".st-entry")).toHaveLength(0);
    expect(fresh.el.querySelector(".st-bar")!.textContent).toContain("1 change");
    await act(async () => void button(fresh.el, "Save")!.click());
    expect(fresh.sent.at(-1)!.body.changes).toEqual([{ kind: "setting", key: "google_agent_addresses", value: [] }]);
  });
  it("edits an agent-only entry with the picker, and leaves a whole-configuration list read-only", async () => {
    const { el } = await mount([apps, ships, repos]);
    // slack_agent_apps: an entry is `{ agent }`, picked from the board's agents.
    expect(el.querySelectorAll(".st-entry")).toHaveLength(0);
    await act(async () => void button(el, "Add entry", ".st-entries")!.click());
    expect(el.querySelectorAll(".st-entry select")).toHaveLength(1);
    // ship and maintainer_repos (whole configurations, `entry` or not) keep the read-only structured row.
    expect([...el.querySelectorAll(".st-readonly")].map((s) => s.textContent)).toEqual(["1 item: acme/api", "1 item: acme/api"]);
    expect(el.querySelectorAll(".st-entries")).toHaveLength(1);
  });
});

describe("a settings card's numeric rows", () => {
  const numeric = [
    row({ key: "spend_day_usd", title: "Daily spend limit", value: 50, default: 50, min: 0, max: 100_000, exclusiveMin: true }),
    row({ key: "computers_max", title: "Computers for agent jobs", value: 8, default: 8, min: 1, max: 64, whole: true }),
  ];
  const render = async (reload?: () => void) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ChangesScope, { onSignIn: () => {}, children: createElement(SettingsCard, { rows: numeric, reload }) })));
    return el;
  };
  const saveButton = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".st-bar button")].find((b) => b.textContent === "Save");
  const type = async (el: HTMLElement, label: string, v: string) => {
    const input = el.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
    await act(async () => void input.dispatchEvent(new Event("input", { bubbles: true })));
  };
  it("refuses a value outside its declared range before filing: 0 for a spend limit, a fraction for a whole count", async () => {
    stubGlobal("fetch", vi.fn(async (path: string) => ({ ok: true, status: 200, text: async () => JSON.stringify(path.includes("/changes") ? { changes: [] } : { identifier: "WOR-900" }) })));
    const el = await render();
    // A spend limit of 0 is not "no limit": compile refuses it, so the card must too.
    await type(el, "Daily spend limit", "0");
    expect(el.textContent).toContain("Needs a number above 0");
    expect(saveButton(el)!.disabled).toBe(true);
    // The same validator accepts a whole count only.
    await type(el, "Daily spend limit", "75");
    await type(el, "Computers for agent jobs", "1.5");
    expect(el.textContent).toContain("Needs a whole number");
    expect(saveButton(el)!.disabled).toBe(true);
    await type(el, "Computers for agent jobs", "9");
    expect(saveButton(el)!.disabled).toBe(false);
    // A bound reads as the owner's own figures.
    await type(el, "Daily spend limit", "100001");
    expect(el.textContent).toContain("at most 100,000");
  });
  it("a bounded number with no value or default (a marketplace module) is a number input and files a number, not text", async () => {
    const sent: unknown[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push(JSON.parse(String(init.body)));
      return { ok: true, status: 200, text: async () => JSON.stringify(path.includes("/changes") ? { changes: [] } : { identifier: "WOR-903" }) };
    }));
    const port = row({ key: "http_port", title: "HTTP port", module: "ports", value: null, set: false, min: 1, max: 65_535, whole: true });
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ChangesScope, { onSignIn: () => {}, children: createElement(SettingsCard, { rows: [port] }) })));
    const input = el.querySelector<HTMLInputElement>("input[aria-label='HTTP port']")!;
    // The declaration's bounds make it a number with nothing to read the type from: a text field would send "5" to compile.
    expect(input.type).toBe("number");
    const set = async (v: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      await act(async () => void input.dispatchEvent(new Event("input", { bubbles: true })));
    };
    // Its declared range holds it, as compile would.
    await set("1.5");
    expect(el.textContent).toContain("Needs a whole number");
    expect(saveButton(el)!.disabled).toBe(true);
    await set("8080");
    expect(saveButton(el)!.disabled).toBe(false);
    await act(async () => void saveButton(el)!.click());
    // The number goes as a number: the string "8080" would fail the apply after the owner's Save.
    expect(sent).toEqual([{ changes: [{ kind: "setting", key: "http_port", value: 8080 }] }]);
  });
  it("locks every control (segmented included) from Save until the change is live, so no edit is dropped", async () => {
    const seg = row({ key: "autonomy", title: "Autonomy", value: "off", default: "off", values: ["off", "tier0", "full"] });
    let release: (v: unknown) => void = () => {};
    const pending = new Promise((r) => (release = r));
    const saved: unknown[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return pending.then(() => ({ ok: true, status: 200, text: async () => JSON.stringify({ identifier: "WOR-901" }) })) as never;
      return { ok: true, status: 200, text: async () => JSON.stringify((saved.length ? { changes: [] } : { changes: [] }) as unknown) };
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ChangesScope, { onSignIn: () => {}, children: createElement(SettingsCard, { rows: [seg] }) })));
    const pick = async (label: string) => act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".ui-seg button")].find((b) => b.textContent === label)!.click());
    await pick("Full");
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>(".st-bar button")].find((b) => b.textContent === "Save")!.click());
    // Save is in flight: the segmented control is disabled, so a click can't become an edit the bar is hidden for.
    for (const b of [...el.querySelectorAll<HTMLButtonElement>(".ui-seg button")]) expect(b.disabled).toBe(true);
    await pick("Off");
    expect(el.querySelector(".ui-seg button[aria-pressed='true']")!.textContent).toBe("Full");
    await act(async () => release(undefined));
  });
});

describe("a settings card left and returned to", () => {
  const applied = (stage: FiledChange["stage"]): FiledChange => ({ identifier: "WOR-902", title: "Settings", createdAt: new Date().toISOString(), stage, items: [{ kind: "setting", key: "spend_day_usd", value: 75 }] });
  it("reloads when a change touching its settings applies, even though it never filed it", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const reload = vi.fn();
    const render = (changes: FiledChange[]) =>
      act(async () => root!.render(createElement(Changes.Provider, { value: { changes, file: async () => "WOR-902", toast: () => {} }, children: createElement(SettingsCard, { rows: [row({ key: "spend_day_usd", title: "Daily spend limit", value: 50, default: 50 })], reload }) })));
    // The card mounts while the change is still being applied (it filed nothing itself, so it has no task of its own to follow).
    await render([applied("applying")]);
    expect(reload).not.toHaveBeenCalled();
    // The change goes live: the card reads its settings again, so the row shows what the server now has.
    await render([applied("applied")]);
    expect(reload).toHaveBeenCalledTimes(1);
    // It reloads once, not on every poll of the same applied change.
    await render([applied("applied")]);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("a settings card that mounts after its change already applied", () => {
  it("still reads its settings again, so a row edited before the card returned shows the live value", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const reload = vi.fn();
    const change = { identifier: "WOR-903", title: "Settings", createdAt: new Date().toISOString(), stage: "applied" as const, items: [{ kind: "setting" as const, key: "spend_day_usd", value: 75 }] };
    await act(async () => root!.render(createElement(Changes.Provider, { value: { changes: [change], file: async () => "WOR-903", toast: () => {} }, children: createElement(SettingsCard, { rows: [row({ key: "spend_day_usd", title: "Daily spend limit", value: 50, default: 50 })], reload }) })));
    // The card never saw the change in flight (it was away); the applied change it finds on its first read is reason enough to read again.
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
