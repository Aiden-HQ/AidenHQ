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

test("the review input names the running and target kernels, the compare URL and the manifest sha256", async () => {
  const w = world({ decision: "approve", reason: "clean" });
  await reviewUpdate(w.review, w.owner, target);
  expect(w.seen).toEqual([target]);
  expect(JSON.stringify(w.seen[0])).toContain(target.running.kernel);
  expect(JSON.stringify(w.seen[0])).toContain(target.kernel);
  expect(JSON.stringify(w.seen[0])).toContain(target.compareUrl);
  expect(JSON.stringify(w.seen[0])).toContain(target.manifestSha256);
});
