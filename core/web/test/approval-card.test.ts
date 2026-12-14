// A chat's approval card (web/src/ApprovalCard.tsx): a pending card opens on the request it covers, read whole
// (`?full=true`), and Approve is enabled only once that request, bound to the card's digest, is on screen.
import { expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { ApprovalCard } from "../src/ApprovalCard";
import type { DecisionRow } from "../src/kernel-home";
import { stubGlobal } from "./stubs";
import { mountNode, settle } from "./render";

const d: DecisionRow = { id: "w1", decision: { id: "d1", state: "pending", digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: false }, task: { id: "t1", identifier: "T-1", title: "Apply a change to the fleet's configuration (commit f9b55c2b5461)" }, agent: { key: "max", name: "Max" }, connection: "gmail", tool: "delete_thread", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const summary = { why: "You must decide this change to your mail settings.", what: "It removes one conversation from your mailbox.", needed: "The message is no longer needed." };
const explanation = (partial: boolean) => ({ id: "w1", sentence: "Delete the thread", summary, decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "gmail", tool: "delete_thread", account: null, args: { text: '{"thread":"Weekly","path":"core/src/board/contract.ts"}', untrusted: true }, rendered: null, partial }, digest: "sha256:9f2c", outcome: null, row: d });

async function mount(partial: boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const paths: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string) => {
    paths.push(path);
    await gate;
    return { ok: true, status: 200, text: async () => JSON.stringify(explanation(partial)) };
  }));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true })));
  const approve = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!;
  const openDetails = () => act(async () => el.querySelector<HTMLElement>("details.approval-more summary")!.click());
  return { el, paths, approve, openDetails, release: () => act(async () => (release(), await new Promise((r) => setTimeout(r, 20)))) };
}

it("keeps Approve off until Details is opened with the whole request, then enables it", async () => {
  const { el, paths, approve, openDetails, release } = await mount(false);
  expect(approve().disabled).toBe(true);
  await release();
  expect(paths).toEqual(["/api/writes/w1?full=true"]);
  expect(el.textContent).toContain('"thread":"Weekly"');
  expect(el.querySelector<HTMLDetailsElement>("details.approval-more")?.open).toBe(false);
  expect(approve().disabled).toBe(true);
  await openDetails();
  expect(el.querySelector<HTMLDetailsElement>("details.approval-more")?.open).toBe(true);
  expect(approve().disabled).toBe(false);
});

it("keeps Approve off when the request shown is only a preview", async () => {
  const { approve, openDetails, release } = await mount(true);
  await release();
  await openDetails();
  expect(approve().disabled).toBe(true);
});

it("opens a pending card with the machine summary first and the request under collapsed Details", async () => {
  const { el, release, approve, openDetails } = await mount(false);
  await release();
  expect(el.querySelector(".approval-head .chat-title")?.textContent).toBe(summary.why);
  const machine = el.querySelector(".approval-summary");
  expect(machine?.textContent).toContain("Why you are deciding this");
  expect(machine?.textContent).toContain("What the change does");
  expect(machine?.textContent).toContain("Why the change is needed");
  expect(machine?.textContent).not.toMatch(/f9b55c2|sha256|core\/src|\.ts\b|delete_thread|gmail/i);
  const details = el.querySelector<HTMLDetailsElement>("details.approval-more");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain("Apply a change to the fleet's configuration (commit f9b55c2b5461)");
  expect(details?.textContent).toContain('"thread":"Weekly"');
  expect(details?.textContent).toContain("core/src/board/contract.ts");
  expect(el.querySelector(".approval-sentence")).toBeNull();
  expect([...el.querySelectorAll(".approval-summary, details.approval-more")].map((e) => e.matches("details"))).toEqual([false, true]);
  expect(approve().disabled).toBe(true);
  await openDetails();
  expect(approve().disabled).toBe(false);
});

it("renders neutral words when no summary is available", async () => {
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ...explanation(false), summary: null }) })));
  const el = await mountNode(createElement("ul", null, createElement(ApprovalCard, { d, open: () => {}, inline: true })));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(el.querySelector(".approval-summary")?.textContent).toContain("An agent asks for your approval.");
  const details = el.querySelector<HTMLDetailsElement>("details.approval-more")!;
  expect(details.open).toBe(false);
  expect(el.querySelector<HTMLButtonElement>("button.approve")?.disabled).toBe(true);
  await act(async () => details.querySelector("summary")!.click());
  expect(el.querySelector<HTMLButtonElement>("button.approve")?.disabled).toBe(false);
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
  await act(async () => el.querySelector<HTMLElement>("details.approval-more summary")!.click());
  const approve = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve");
  await act(async () => approve()!.click());
  await settle(2, 10);
  expect(posts).toHaveLength(1);
  expect(reads).toBe(2);
  expect(approve()).toBeUndefined();
});
