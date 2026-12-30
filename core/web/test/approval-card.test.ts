// A chat's approval card (web/src/ApprovalCard.tsx): a pending card shows its content first, read whole (`?full=true`).
// Approve works in one tap only when the card carries every argument; otherwise the full request must be opened first.
import { expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { ApprovalCard } from "../src/ApprovalCard";
import type { DecisionRow } from "../src/kernel-home";
import { stubGlobal } from "./stubs";
import { mountNode, settle } from "./render";

const d: DecisionRow = { id: "w1", decision: { id: "d1", state: "pending", digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: false }, task: { id: "t1", identifier: "T-1", title: "Apply a change to the fleet's configuration (commit f9b55c2b5461)" }, agent: { key: "max", name: "Max" }, connection: "gmail", tool: "delete_thread", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const summary = { why: "You must decide this change to your mail settings.", what: "It removes one conversation from your mailbox.", needed: "The message is no longer needed." };
const card = (complete: boolean) => ({ layout: "action", title: "Delete thread?", action: "Delete thread", waits: "waiting for your approval", check: "Did it go through?", fields: [{ label: "Thread", value: "Weekly" }], body: null, more: 0, complete });
const explanation = (partial: boolean, complete = false) => ({ id: "w1", card: card(complete), sentence: "Delete the thread", summary, decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "gmail", tool: "delete_thread", account: null, args: { text: '{"thread":"Weekly","path":"core/src/board/contract.ts"}', untrusted: true }, rendered: null, partial }, digest: "sha256:9f2c", outcome: null, row: d });

async function mount(partial: boolean, complete = false) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const paths: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string) => {
    paths.push(path);
    await gate;
    return { ok: true, status: 200, text: async () => JSON.stringify(explanation(partial, complete)) };
  }));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true })));
  const approve = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.classList.contains("approve"))!;
  const showFull = () => [...el.querySelectorAll<HTMLButtonElement>(".approval-actions button")].find((b) => b.textContent === "Show full request");
  const openDetails = () => act(async () => el.querySelector<HTMLElement>("details.approval-full summary")!.click());
  return { el, paths, approve, showFull, openDetails, release: async () => (await act(async () => release()), await settle(2)) };
}

it("approves in one tap, with the action on the button, when the card shows every argument", async () => {
  const { el, approve, release } = await mount(false, true);
  expect(approve().disabled).toBe(true);
  await release();
  expect(approve().disabled).toBe(false);
  expect(approve().textContent).toBe("Delete thread");
  expect(el.querySelector(".approval-sentence")?.textContent).toBe("Delete thread?");
  expect(el.querySelector(".write-card dd")?.textContent).toBe("Weekly");
  expect(el.querySelector(".approval-blocked")).toBeNull();
});

it("keeps Approve off until the full request is opened when the card does not show everything", async () => {
  const { el, paths, approve, showFull, release } = await mount(false);
  expect(approve().disabled).toBe(true);
  await release();
  expect(paths).toEqual(["/api/writes/w1?full=true"]);
  expect(el.textContent).toContain('"thread":"Weekly"');
  expect(el.querySelector<HTMLDetailsElement>("details.approval-full")?.open).toBe(false);
  expect(el.querySelector(".approval-blocked")?.textContent).toBe("Not everything is shown above. Open the full request to approve.");
  // While it is blocked the one primary button is the way there; Approve takes its place once the request is open.
  expect(approve()).toBeUndefined();
  await act(async () => showFull()!.click());
  await settle(2);
  expect(el.querySelector<HTMLDetailsElement>("details.approval-full")?.open).toBe(true);
  expect(showFull()).toBeUndefined();
  expect(approve().disabled).toBe(false);
});

it("keeps Approve off when the request shown is only a preview", async () => {
  const { approve, showFull, openDetails, release } = await mount(true);
  await release();
  await openDetails();
  expect(approve()).toBeUndefined();
  expect(showFull()).toBeDefined();
});

it("puts the content first, then the full request and the explanation behind closed folds", async () => {
  const { el, release } = await mount(false);
  await release();
  expect([...el.querySelectorAll(".write-card, details.approval-full, details.approval-more")].map((e) => e.className.split(" ").at(-1))).toEqual(["write-card", "approval-full", "approval-more"]);
  expect([...el.querySelectorAll<HTMLDetailsElement>("details")].some((d) => d.open)).toBe(false);
  const machine = el.querySelector(".approval-summary");
  expect(machine?.textContent).toContain("Why you are deciding this");
  expect(machine?.textContent).not.toMatch(/f9b55c2|sha256|core\/src|\.ts\b|delete_thread|gmail/i);
  expect(el.querySelector("details.approval-full")?.textContent).toContain("core/src/board/contract.ts");
  expect(el.querySelector("details.approval-more")?.textContent).toContain("Apply a change to the fleet's configuration (commit f9b55c2b5461)");
});

it("leaves the summary out when there is none: the card already says it", async () => {
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ...explanation(false), summary: null }) })));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true })));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(el.querySelector(".write-card")).not.toBeNull();
  expect(el.querySelector(".approval-summary")).toBeNull();
});

it("shows the ask the request came from, fenced as someone else's words", async () => {
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ...explanation(false), asked: { text: "Never spend over $50", untrusted: true } }) })));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true })));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(el.querySelector("blockquote.home-draft")?.textContent).toBe("Never spend over $50");
});

it("folds an expired card to one muted line, a tap shows it whole, and a card links to itself alone", async () => {
  const expired: DecisionRow = { ...d, decision: { ...d.decision!, state: "expired" }, reason: "replaced by a newer request" };
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(explanation(false)) })));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d: expired, open: () => {} })));
  const line = el.querySelector<HTMLButtonElement>(".approval-folded .folded-line")!;
  expect(line.textContent).toContain("Replaced request");
  await act(async () => line.click());
  expect(el.querySelector(".approval-folded")).toBeNull();
  expect(el.querySelector<HTMLAnchorElement>("a.approval-id")?.getAttribute("href")).toBe("#/approvals/w1");
});

it("reads a card alone again when the kernel says it already ended, and drops its buttons", async () => {
  const { CardAlone } = await import("../src/HomeDrawer");
  const ended = { ...d, state: "cancelled" as const, decision: { ...d.decision!, state: "expired" as const } };
  let reads = 0;
  const posts: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string }) => {
    if (init?.method === "POST") {
      posts.push(path);
      return { ok: false, status: 422, text: async () => JSON.stringify({ code: "not_pending", why: "this decision already ended" }) };
    }
    reads++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...explanation(false), row: reads === 1 ? d : ended }) };
  }));
  const el = await mountNode(createElement(CardAlone, { write: "w1", onClose: () => {} }));
  await settle(2, 10);
  await act(async () => el.querySelector<HTMLElement>("details.approval-full summary")!.click());
  const approve = () => el.querySelector<HTMLButtonElement>("button.approve") ?? undefined;
  await act(async () => approve()!.click());
  await settle(2, 10);
  expect(posts).toHaveLength(1);
  expect(reads).toBe(2);
  expect(approve()).toBeUndefined();
});
