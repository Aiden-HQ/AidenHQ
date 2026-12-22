// The Browser page over the browser module's owner tools and a fake remote screen in place of noVNC: taking and giving back
// control, what reaches the screen from the phone keyboard and paste, and what the page says in each state.
import { describe, expect, it, mock } from "bun:test";
import { act, createElement } from "react";
import { BrowserPage } from "../src/modules/browser/page";
import { viewerId, type BrowserState } from "../src/modules/browser/data";
import { inputChanges } from "../src/modules/browser/typing";
import { answer, mountNode, settle, stubKernel } from "./render";

const screens: FakeScreen[] = [];
class FakeScreen extends EventTarget {
  viewOnly = false;
  focusOnClick = true;
  scaleViewport = false;
  clipViewport = false;
  dragViewport = false;
  typed: number[] = [];
  constructor(_holder: unknown, readonly url: string) {
    super();
    screens.push(this);
    queueMicrotask(() => this.dispatchEvent(new Event("connect")));
  }
  sendKey(sym: number, _code: string, down?: boolean) {
    if (down === undefined && !this.viewOnly) this.typed.push(sym);
  }
  disconnect() {}
}
mock.module("@novnc/novnc", () => ({ default: FakeScreen }));

const FREE: BrowserState = { generation: 1, holder: "free", browser: "up", profile: "ok" };

function board(initial: Partial<BrowserState>, o: { on?: boolean } = {}) {
  screens.length = 0;
  const world = { state: { ...FREE, ...initial } as BrowserState, acts: [] as { tool: string; arguments: Record<string, unknown>; request?: string }[] };
  stubKernel((path, method, body) => {
    if (path.startsWith("/api/pages/browser/tools/")) {
      const tool = path.split("/").at(-1)!;
      if (tool === "browser_state") return { result: world.state };
      world.acts.push({ tool, ...body });
      const g = world.state.generation + 1;
      if (body.arguments.generation !== world.state.generation) return { result: { applied: false, why: "Someone else got there first.", state: world.state } };
      world.state = tool === "browser_take" ? { ...FREE, generation: g, holder: "owner", controllerId: viewerId() } : { ...FREE, generation: g };
      return { result: { applied: true, state: world.state } };
    }
    if (method === "GET" && path === "/api/pages") return { pages: o.on === false ? [] : [{ id: "browser", title: "Browser", module: "browser", icon: "apps", order: 1 }] };
    if (path.startsWith("/api/modules")) return { modules: [{ name: "browser", turnOnNote: "About 0.5 GB to download." }], library: [], problems: [] };
    return answer({ code: "not_found", why: path }, 404);
  });
  return world;
}

const show = async () => {
  const el = await mountNode(createElement(BrowserPage));
  await settle();
  return el;
};
const button = (el: Element, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name);
const press = async (el: Element, name: string) => {
  await act(async () => button(el, name)!.click());
  await settle();
};
const edit = async (input: HTMLTextAreaElement, value: (held: string) => string, caret?: number) => {
  await act(async () => {
    const next = value(input.value);
    input.value = next;
    input.setSelectionRange(caret ?? next.length, caret ?? next.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("the Browser page", () => {
  it("takes control, types what the phone keyboard and a paste give it, and gives control back", async () => {
    const world = board({});
    const el = await show();
    expect(el.textContent).toContain("Nobody is driving");
    expect(screens[0]!.url).toContain(`/api/sockets/browser/browser/screen?viewer=${viewerId()}`);
    expect(screens[0]!.viewOnly).toBe(true);
    expect(el.querySelector("textarea")).toBeNull();

    await press(el, "Take control");
    expect(world.acts[0]).toMatchObject({ tool: "browser_take", arguments: { generation: 1, viewer: viewerId() } });
    expect(world.acts[0]!.request).toBeTruthy();
    expect(screens[0]!.viewOnly).toBe(false);
    expect(el.textContent).toContain("You're driving");
    // A laptop with a touchscreen: the mouse focuses the screen for its keys, a finger leaves the on-screen keyboard up.
    Object.defineProperty(navigator, "maxTouchPoints", { value: 10, configurable: true });
    for (const [pointerType, focuses] of [["touch", false], ["mouse", true]] as const) {
      await act(async () => void el.querySelector(".bs-screen")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType })));
      expect(screens[0]!.focusOnClick).toBe(focuses);
    }

    const input = el.querySelector("textarea")!;
    await act(async () => input.focus());
    await edit(input, (held) => `${held}teh`);
    // What was typed stays in the input, so autocorrect finds the word it replaces; then two deletes.
    expect(input.value.endsWith(" teh")).toBe(true);
    await edit(input, (held) => `${held.slice(0, -3)}the `);
    await edit(input, (held) => held.slice(0, -2));
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "é1\n" } });
    await act(async () => void input.dispatchEvent(paste));
    // The correction takes back "eh" and types "he ": the remote field reads "the " before the two deletes.
    expect(screens[0]!.typed).toEqual([..."teh", 0xff08, 0xff08, ..."he ", 0xff08, 0xff08, "é", "1"].map((k) => (typeof k === "number" ? k : k.codePointAt(0)!)));

    // The input's own cursor moved back and typed there: the remote one did not, so what follows is taken back and typed again.
    screens[0]!.typed.length = 0;
    await edit(input, (held) => `${held}ac`);
    await edit(input, (held) => `${held.slice(0, -1)}bc`, input.value.length);
    expect(screens[0]!.typed).toEqual([0x61, 0x63, 0xff08, 0x62, 0x63]);

    await press(el, "Done");
    expect(world.acts[1]).toMatchObject({ tool: "browser_done", arguments: { generation: 2, viewer: viewerId() } });
    expect(screens[0]!.viewOnly).toBe(true);
  });

  it("says what an agent asks for, offers Skip, and shows the current state when a press comes too late", async () => {
    const world = board({ holder: "agent", taskId: "T-12", handoffId: "handoff-1", reason: { kind: "blocked", text: "The shop refuses automated browsers." } });
    const el = await show();
    expect(el.textContent).toContain("This site blocks the browser");
    expect(el.textContent).toContain("The shop refuses automated browsers.");
    expect(el.querySelector('a[href="#/t/T-12"]')?.textContent).toBe("Open the task");
    expect(el.querySelectorAll("button.primary:not(dialog button)")).toHaveLength(1);
    world.state = { ...FREE, generation: 5, holder: "owner", controllerId: "another-tab-viewer" };
    await press(el, "Skip");
    expect(world.acts[0]).toMatchObject({ tool: "browser_skip", arguments: { generation: 1, handoffId: "handoff-1" } });
    expect(el.textContent).toContain("Someone else got there first.");
    expect(el.textContent).toContain("Another tab has control");
    expect(button(el, "Take control here")).toBeDefined();
  });

  it("says the owner is needed, until when, and offers no control of a browser that isn't running", async () => {
    board({ handoffId: "handoff-1", browser: "down", expiresAt: "2026-12-23T10:00:00Z", reason: { kind: "code", text: "Enter the code the shop sent." } });
    const el = await show();
    expect(el.querySelector(".bs-who")?.textContent).toBe("Needs you");
    expect(el.textContent).toContain("The browser is kept for you until");
    expect(el.textContent).toContain("The browser isn't running.");
    expect(button(el, "Take control")!.disabled).toBe(true);
    expect(screens).toHaveLength(0);
  });

  it("says when the module is off, what turning it on uses, and asks nothing of it", async () => {
    board({}, { on: false });
    const el = await show();
    expect(el.textContent).toContain("The browser is off.");
    expect(el.textContent).toContain("About 0.5 GB to download.");
    expect(screens).toHaveLength(0);
  });
});

describe("input changes", () => {
  it("count Backspaces in code points and never split a pair", () => {
    expect(inputChanges("a😀", "a")).toEqual({ backspaces: 1, text: "" });
    expect(inputChanges("a😀", "a😁")).toEqual({ backspaces: 1, text: "😁" });
  });
});
