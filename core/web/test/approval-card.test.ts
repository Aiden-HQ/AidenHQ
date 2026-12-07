// A chat's approval card (web/src/ApprovalCard.tsx): a pending card opens on the request it covers, read whole
// (`?full=true`), and Approve is enabled only once that request, bound to the card's digest, is on screen.
import { afterEach, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApprovalCard } from "../src/ApprovalCard";
import type { DecisionRow } from "../src/kernel-home";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const d: DecisionRow = { id: "w1", decision: { id: "d1", state: "pending", digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: false }, task: null, agent: { key: "max", name: "Max" }, connection: "gmail", tool: "delete_thread", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const explanation = (partial: boolean) => ({ id: "w1", sentence: "Delete the thread", decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "gmail", tool: "delete_thread", account: null, args: { text: '{"thread":"Weekly"}', untrusted: true }, rendered: null, partial }, digest: "sha256:9f2c", outcome: null });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

async function mount(partial: boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const paths: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string) => {
    paths.push(path);
    await gate;
    return { ok: true, status: 200, text: async () => JSON.stringify(explanation(partial)) };
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true }))));
  const approve = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!;
  return { el, paths, approve, release: () => act(async () => (release(), await new Promise((r) => setTimeout(r, 20)))) };
}

it("keeps Approve off until the whole request shows, then enables it", async () => {
  const { el, paths, approve, release } = await mount(false);
  expect(approve().disabled).toBe(true);
  await release();
  expect(paths).toEqual(["/api/writes/w1?full=true"]);
  expect(el.textContent).toContain('{"thread":"Weekly"}');
  expect(approve().disabled).toBe(false);
});

it("keeps Approve off when the request shown is only a preview", async () => {
  const { approve, release } = await mount(true);
  await release();
  expect(approve().disabled).toBe(true);
});

it("turns Approve off again when the request is hidden and reopened, until it shows once more", async () => {
  let calls = 0;
  stubGlobal("fetch", vi.fn(async () => {
    calls++;
    // The second read never answers: the reopened panel is still loading.
    if (calls > 1) await new Promise(() => undefined);
    return { ok: true, status: 200, text: async () => JSON.stringify(explanation(false)) };
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true }))));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  const button = (text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith(text))!;
  expect(button("Approve").disabled).toBe(false);
  await act(async () => button("Hide").click());
  await act(async () => button("Explain").click());
  expect(button("Approve").disabled).toBe(true);
});

it("shows the ask the request came from, fenced as someone else's words", async () => {
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ...explanation(false), asked: { text: "Never spend over $50", untrusted: true } }) })));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true }))));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(el.querySelector("blockquote.home-draft")?.textContent).toBe("Never spend over $50");
});
