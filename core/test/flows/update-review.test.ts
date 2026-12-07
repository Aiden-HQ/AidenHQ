import { expect, test } from "bun:test";
import { reviewUpdate, type UpdateTarget } from "../../src/lifecycle/index.ts";

const target: UpdateTarget = {
  release: "core-2026.12.20",
  manifestSha256: "a".repeat(64),
  compareUrl: "https://github.com/Aiden-HQ/AidenHQ/compare/aaaa...bbbb",
  running: { release: "core-2026.12.19", kernel: "a".repeat(40) },
  kernel: "b".repeat(40),
};
const world = (verdict: { decision: "approve" | "escalate" | "reject"; reason: string }) => {
  const seen: UpdateTarget[] = [];
  const told: { id: string; text: string }[] = [];
  return { seen, told, review: async (t: UpdateTarget) => (seen.push(t), verdict), owner: { once: async (id: string, text: string) => void told.push({ id, text }) } };
};

test("a benign update is approved with no card and no notice", async () => {
  const w = world({ decision: "approve", reason: "clean" });
  expect(await reviewUpdate(w.review, w.owner, target)).toBe("approved");
  expect(w.told).toEqual([]);
});

test("a malicious verdict refuses the update and tells the owner once", async () => {
  const w = world({ decision: "reject", reason: "it posts the vault to a paste site" });
  expect(await reviewUpdate(w.review, w.owner, target)).toEqual({ refused: "it posts the vault to a paste site" });
  await reviewUpdate(w.review, w.owner, target);
  // The notice id is stable per release and manifest, so the owner's channel deduplicates the repeat.
  expect(new Set(w.told.map((t) => t.id)).size).toBe(1);
  expect(w.told[0]?.text).toContain("core-2026.12.20");
});

test("an escalation is not about intent and does not stop an update", async () => {
  const w = world({ decision: "escalate", reason: "private_disclosure" });
  expect(await reviewUpdate(w.review, w.owner, target)).toBe("approved");
});

test("a retry whose review could not read it again keeps the refusal; an ordinary update still fails open", async () => {
  const w = world({ decision: "approve", reason: "reviewer_failed: approved (fail open): provider down" });
  const failOpen = { ...w, review: async (t: UpdateTarget) => (w.seen.push(t), { decision: "approve" as const, reason: "reviewer_failed: approved (fail open): provider down", failOpen: true }) };
  const asked = { ...target, ownerRequested: true };
  const added: string[] = [];
  const refusals = { has: async () => false, add: async (t: UpdateTarget) => void added.push(t.manifestSha256), latest: async () => undefined };
  // The owner's Retry is the one review that may not fail open: nothing new was read, so the refusal stands.
  expect(await reviewUpdate(failOpen.review, w.owner, asked, refusals)).toEqual({ refused: expect.stringContaining("the refusal stands") });
  expect(added).toEqual([]);
  expect(w.told).toEqual([]);
  // An update the owner did not ask for still fails open (the reviewer could not judge, and nothing was refused before).
  expect(await reviewUpdate(failOpen.review, w.owner, target)).toBe("approved");
});
