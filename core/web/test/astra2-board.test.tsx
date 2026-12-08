// Fixes from the pre-cutover audit that live in the web: a member's session, an invitation's sign-in destination, a stale
// card's label, a thread's cache lifetime.
import { afterAll, afterEach, beforeAll, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApprovalCard } from "../src/ApprovalCard";
import { frameApi } from "../src/kernel-frame";
import type { DecisionRow } from "../src/kernel-home";
import { threadQuery } from "../src/queries";
import { SignIn } from "../src/SignIn";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const body = (data: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
const happy = (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM;
beforeAll(() => happy.setURL("http://localhost:3000/"));
afterAll(() => happy.setURL("about:blank"));
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  location.hash = "";
  unstubAllGlobals();
  vi.restoreAllMocks();
});
const wait = (ms = 25) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

it("a signed-in member's session read is the member's screen, not a connectivity error", async () => {
  stubGlobal("fetch", vi.fn(async () => body({ code: "not_owner", why: "only the owner uses the board" }, 403)));
  expect(await frameApi.session()).toMatchObject({ role: "member" });
  // Any other refusal is still an error.
  stubGlobal("fetch", vi.fn(async () => body({ code: "boom", why: "nope" }, 500)));
  await expect(frameApi.session()).rejects.toThrow("nope");
});

it("signing in from an invitation page does not return to the spent invitation", async () => {
  location.hash = "#/invite/abc123";
  const replaced = vi.spyOn(history, "replaceState");
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => (init?.method === "POST" ? body({ ok: true }) : body({ login: "password", issuer: null }))));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SignIn)));
  await wait();
  const set = async (label: string, v: string) => {
    const input = [...el.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  await set("Email", "ray@example.com");
  await set("Password", "ray chose this one");
  await set("Authenticator code", "123456");
  await act(async () => void el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await wait();
  expect(replaced.mock.calls.map((c) => c[2])).toEqual(["#/"]);
});

const stale: DecisionRow = { id: "w1", decision: { id: "d1", state: "rejected", digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: true }, task: null, agent: { key: "max", name: "Max" }, connection: "gmail", tool: "delete_thread", state: "refused", decidedBy: null, via: "mcp", reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };

it("a card cleared as stale reads Cleared, not Rejected", async () => {
  stubGlobal("fetch", vi.fn(async () => body({})));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement("ul", null, createElement(ApprovalCard, { d: stale, open: () => {}, inline: true }))));
  expect(el.textContent).toContain("Cleared");
  expect(el.textContent).not.toContain("Rejected");
});

it("a visited chat thread leaves memory after a while", () => {
  expect(threadQuery("t1").gcTime).toBe(5 * 60_000);
});
