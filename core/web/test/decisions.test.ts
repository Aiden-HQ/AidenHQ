// Agents › Decisions (web/src/Decisions.tsx): a write the AI reviewer passed stays visible, an escalated one waits on the owner
// (not in "Being reviewed"), and the list asks the kernel for as many writes as it serves.
import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { DecisionsView } from "../src/Decisions";
import type { DecisionRow } from "../src/kernel-ops";
import { answer, fakeEvents, renderView } from "./render";

const base: DecisionRow = { id: "11111111-1111-4111-8111-111111111111", decision: null, task: null, agent: { key: "aiden", name: "Aiden" }, connection: "gmail", tool: "send", state: "delivered", decidedBy: "code", via: null, reason: null, outcome: "Delivered", createdAt: "2026-12-07T08:00:00Z" };
const row = (id: string, over: Partial<DecisionRow>): DecisionRow => ({ ...base, id: `${id.repeat(8)}-1111-4111-8111-111111111111`, ...over });
const decision = (state: "pending" | "approved") => ({ id: "22222222-2222-4222-8222-222222222222", state, digest: "d", expiresAt: "2026-12-08T08:00:00Z", stale: false });

async function mount(rows: DecisionRow[]) {
  fakeEvents();
  const { el, sent } = await renderView(createElement(DecisionsView, {}), () => answer({ rows }));
  return { el, paths: sent.map((s) => s.path) };
}

describe("Decisions", () => {
  it("keeps a write the AI reviewer passed visible and hides only code's quick actions", async () => {
    const { el, paths } = await mount([row("a", { decidedBy: "reviewer" }), row("b", { decidedBy: "code" })]);
    expect(paths[0]).toContain("limit=200");
    expect(el.querySelectorAll(".history li")).toHaveLength(1);
    expect(el.textContent).toContain("decided by reviewer");
    expect(el.textContent).toContain("Show 1 quick action");
  });

  it("an escalated write waits on the owner: not under Being reviewed, and the page does not open there", async () => {
    const { el } = await mount([row("c", { state: "awaiting_decision", decision: decision("pending"), decidedBy: null })]);
    const tabs = [...el.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    expect(tabs.find((t) => t.getAttribute("aria-selected") === "true")?.textContent).toContain("All");
    expect(tabs.find((t) => t.textContent?.startsWith("Being reviewed"))?.textContent).toContain("0");
    expect(el.textContent).toContain("Waiting for you");
  });
});

describe("filters", () => {
  const tab = (el: Element, name: string) => [...el.querySelectorAll<HTMLButtonElement>("[role=tab]")].find((t) => t.textContent?.startsWith(name))!;
  const d = { ...decision("approved"), id: "33333333-3333-4333-8333-333333333333" };

  it("keeps an older failure in Failed when a later independent write with the same request delivered", async () => {
    const { el } = await mount([row("a", { decision: d, state: "delivered" }), row("b", { decision: d, state: "failed", outcome: "refused" })]);
    expect(el.querySelectorAll(".history li")).toHaveLength(2);
    expect(tab(el, "Failed").textContent).toContain("1");
    expect(el.textContent).not.toContain("tries");
  });

  it("lists only finished writes under Done: not one still sending or approved and not yet sent", async () => {
    const { el } = await mount([row("a", { state: "delivered", decidedBy: "reviewer" }), row("b", { state: "sending", decision: d, decidedBy: "owner" }), row("c", { state: "intent", decision: d, decidedBy: "owner" })]);
    expect(tab(el, "Done").textContent).toContain("1");
    expect(tab(el, "All").textContent).toContain("3");
  });
});
