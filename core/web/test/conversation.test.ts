// A chat's live word (web/src/conversation.ts liveOf): queued only for real queued work, failed from the newest attempt when
// nothing runs or waits to run, whatever the task's lane says.
import { describe, expect, it } from "bun:test";
import { liveOf, ranFor, runOf } from "../src/conversation";

const attempt = (state: string, endedAt: string | null = "2026-12-06T08:01:00Z") => ({ id: "at1", agent: "Aiden", state, startedAt: "2026-12-06T08:00:00Z", endedAt, why: null });
const at = "2026-12-06T08:00:00Z";

describe("a chat's live word", () => {
  it("is idle for an open chat with nothing running or queued", () => {
    expect(liveOf({ attempts: [attempt("done")], waiting: null })).toBe("idle");
    expect(liveOf({ attempts: [], waiting: null })).toBe("idle");
  });
  it("asks for the owner's reply even while the parked attempt has not ended", () => {
    const waiting = { kind: "reply" as const, toOwner: true, since: at } as never;
    expect(liveOf({ attempts: [attempt("running", null)], waiting })).toBe("asking");
  });
  it("is queued only when the task's work is queued", () => {
    expect(liveOf({ attempts: [attempt("done")], waiting: null, working: { agent: "Aiden", since: null, queued: true } })).toBe("queued");
  });
  it("is failed when the newest attempt failed and nothing runs or waits to run", () => {
    expect(liveOf({ attempts: [attempt("failed")], waiting: null })).toBe("failed");
    expect(liveOf({ attempts: [attempt("failed")], waiting: null, working: { agent: "Aiden", since: null, queued: true } })).toBe("queued");
  });
  it("is working while an attempt runs", () => {
    expect(liveOf({ attempts: [attempt("running", null)], waiting: null })).toBe("working");
    expect(liveOf({ attempts: [], waiting: null, working: { agent: "Aiden", since: at, queued: false } })).toBe("working");
  });
});

describe("the run a reply came from", () => {
  const run = (id: string, startedAt: string, endedAt: string | null) => ({ id, startedAt, endedAt });
  it("is the newest run that had started by the reply and had not ended before it", () => {
    const attempts = [run("r2", "2026-12-06T09:00:00Z", "2026-12-06T09:01:05Z"), run("r1", "2026-12-06T08:00:00Z", "2026-12-06T08:00:30Z")];
    expect(runOf(attempts, "2026-12-06T09:01:00Z")).toEqual({ id: "r2", seconds: 65 });
    expect(runOf(attempts, "2026-12-06T08:00:20Z")).toEqual({ id: "r1", seconds: 30 });
    expect(runOf(attempts, "2026-12-06T08:30:00Z")).toBeNull();
    // A run that has not ended yet has no length to show.
    expect(runOf([run("r3", "2026-12-06T10:00:00Z", null)], "2026-12-06T10:00:10Z")).toBeNull();
  });
  it("is told as seconds, then minutes", () => {
    expect(ranFor(12)).toBe("12s");
    expect(ranFor(65)).toBe("1m 5s");
  });
});
