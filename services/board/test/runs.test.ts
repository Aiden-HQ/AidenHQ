// GET /api/runs/:id (runs.ts buildRun): a failed run's record — the kernel appends it after the engine's own last words — is its
// own timeline entry, so a long engine message cannot clip the kill diagnosis out of the run view.
import { describe, expect, it } from "bun:test";
import { makeRuns } from "../src/runs.js";

const KILL = "The job failed: the sandbox (OOM-killed) ran out of memory and killed the run's process (the container's configured memory limit is 12 GB); the run's work is not a verdict on the task (the last sample of the box's top processes (pid, pgid, RSS kB, command): 4242 4242 8388608 bun test /tmp/hs/probe.test.ts)";

const view = async (final: string, state = "failed") => {
  const runs = makeRuns({
    work: { job: async (id) => ({ id, agent: "agent-1", task: "task-1", engine: "closed", state, started_at: "2026-12-04T14:42:24Z", ended_at: "2026-12-04T14:44:44Z", session: null, exit: state === "done" ? 0 : 128, progress: { said: null, plan: [], steps: [] }, final }) },
    report: async <T>() => [] as T,
  });
  return (await runs("j-0123456789abcdef"))!;
};

describe("run view of a failed run's record", () => {
  it("keeps the kill diagnosis visible behind an engine message longer than the clip", async () => {
    const words = `write_stdin failed: stdin is closed for this session. ${"detail ".repeat(120)}`.trim();
    const v = await view(`${words}\n\n${KILL}`);
    const message = v.timeline.find((e) => e.kind === "message")!;
    const record = v.timeline.find((e) => e.kind === "error" && e.text.startsWith("The job failed:"))!;
    expect(message.text.startsWith("write_stdin failed")).toBe(true);
    expect(message.text.length).toBeLessThanOrEqual(601);
    expect(record.text).toContain("the sandbox (OOM-killed) ran out of memory");
    expect(record.text).toContain("4242 4242 8388608 bun test /tmp/hs/probe.test.ts");
  });

  it("keeps the sampler's rows visible behind two full-length steps", async () => {
    const steps = `the run's last steps: ${"s".repeat(200)}; ${"t".repeat(200)}`;
    const v = await view(`engine words\n\nThe job failed: the sandbox (OOM-killed) ran out of memory; ${steps}; the last sample of the box's top processes (pid, pgid, RSS kB, command): 4242 4242 8388608 bun test /tmp/hs/probe.test.ts`);
    const record = v.timeline.find((e) => e.kind === "error" && e.text.startsWith("The job failed:"))!;
    expect(record.text).toContain("4242 4242 8388608 bun test /tmp/hs/probe.test.ts");
  });

  it("does not split a failed engine's reply that quotes the phrase", async () => {
    const v = await view("Earlier I saw\n\nThe job failed: the build broke.\n\nThen I retried.");
    expect(v.timeline.filter((e) => e.kind === "error" && e.text.startsWith("The job failed: the build broke"))).toEqual([]);
    expect(v.timeline.filter((e) => e.kind === "message")).toHaveLength(1);
  });

  it("does not split a successful reply that mentions the phrase", async () => {
    const v = await view("Last time\n\nThe job failed: the sandbox was killed.\n\nI fixed it.", "done");
    expect(v.timeline.filter((e) => e.kind === "error")).toEqual([]);
    expect(v.timeline.filter((e) => e.kind === "message")).toHaveLength(1);
  });

  it("shows a healthy run's own words as one message, with no record", async () => {
    const v = await view("write_stdin failed: stdin is closed for this session");
    expect(v.timeline.filter((e) => e.kind === "message")).toEqual([{ at: "2026-12-04T14:44:44Z", kind: "message", text: "write_stdin failed: stdin is closed for this session", ok: true }]);
    expect(v.timeline.some((e) => e.kind === "error" && e.text.startsWith("The job failed:"))).toBe(false);
  });
});
