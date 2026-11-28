// A settings card (web/src/SettingsForm.tsx): editing rows opens one Save/Discard bar, and Save files every change in one request.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingsCard } from "../../web/src/SettingsForm";
import { Changes, ChangesScope } from "../../web/src/settings-ui";
import type { FiledChange, SettingRow } from "../../web/src/types";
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
