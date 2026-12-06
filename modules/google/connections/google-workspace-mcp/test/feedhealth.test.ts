import { describe, expect, it } from "bun:test";
import { feedHealth } from "../src/feedhealth.js";

/** A recording warehouse and an in-memory health state, with a clock the test moves. */
function setup() {
  let at = 1_000_000;
  const state = new Map<string, { at?: number; gap?: true }>();
  const gaps: string[] = [], passes: string[] = [];
  const sources = {
    gap: async (source: string, scope: string) => void gaps.push(`${source}:${scope}`),
    run: async (source: string, scope: string) => (passes.push(`${source}:${scope}`), 0),
  };
  const store = {
    lastPass: (k: string) => state.get(k)?.at,
    gapOpen: (k: string) => state.get(k)?.gap === true,
    markGap: (k: string) => { const e = state.get(k) ?? {}; e.gap = true; state.set(k, e); },
    markPass: (k: string, t: number) => { const e = state.get(k) ?? {}; e.at = t; delete e.gap; state.set(k, e); },
  };
  const health = feedHealth({ sources, state: store, log: { warn: () => {} }, now: () => at, everyMs: 5 * 60_000 });
  return { health, gaps, passes, advance: (ms: number) => void (at += ms) };
}

describe("feed health rows", () => {
  it("writes a pass row at most once per interval, and refreshes once the interval has passed", async () => {
    const t = setup();
    await t.health.pass("gmail_feed", "me@x.com");
    await t.health.pass("gmail_feed", "me@x.com");
    expect(t.passes).toEqual(["gmail_feed:me@x.com"]);
    t.advance(5 * 60_000);
    await t.health.pass("gmail_feed", "me@x.com");
    expect(t.passes).toHaveLength(2);
  });

  it("a gap always writes, and the next healthy poll writes the clearing pass even inside the interval", async () => {
    const t = setup();
    await t.health.pass("drive_feed", "me@x.com");
    await t.health.gap("drive_feed", "me@x.com", "rejected token");
    t.advance(1_000); // well inside the interval
    await t.health.pass("drive_feed", "me@x.com");
    expect(t.gaps).toEqual(["drive_feed:me@x.com"]);
    expect(t.passes).toEqual(["drive_feed:me@x.com", "drive_feed:me@x.com"]);
    await t.health.pass("drive_feed", "me@x.com"); // the gap is cleared: back to the interval
    expect(t.passes).toHaveLength(2);
  });

  it("a gap whose write rejects is not recorded in state, so a later pass is not read as its recovery", async () => {
    let at = 1_000_000;
    const state = new Map<string, { at?: number; gap?: true }>();
    const store = {
      lastPass: (k: string) => state.get(k)?.at,
      gapOpen: (k: string) => state.get(k)?.gap === true,
      markGap: (k: string) => { const e = state.get(k) ?? {}; e.gap = true; state.set(k, e); },
      markPass: (k: string, t: number) => { const e = state.get(k) ?? {}; e.at = t; delete e.gap; state.set(k, e); },
    };
    const passes: string[] = [];
    const health = feedHealth({
      sources: { gap: async () => { throw new Error("warehouse down"); }, run: async (s: string, a: string) => (passes.push(`${s}:${a}`), 0) },
      state: store, log: { warn: () => {} }, now: () => at, everyMs: 5 * 60_000,
    });
    await health.gap("gmail_feed", "me@x.com", "history expired");
    expect(store.gapOpen("gmail_feed\0me@x.com")).toBe(false);
    await health.pass("gmail_feed", "me@x.com"); // no gap recorded: a normal pass, inside the interval's first write
    at += 1_000;
    await health.pass("gmail_feed", "me@x.com"); // and still bounded by the interval, not treated as a recovery
    expect(passes).toEqual(["gmail_feed:me@x.com"]);
  });

  it("a gap whose row the store reports as not landed is not recorded in state, so it is not read as a recovery", async () => {
    const marks: string[] = [];
    const health = feedHealth({
      // 0.5.40's gap() resolves false for an absent warehouse (no throw): the marker did not land.
      sources: { gap: async () => false, run: async () => 0 },
      state: { lastPass: () => undefined, gapOpen: () => false, markGap: () => void marks.push("gap"), markPass: () => void marks.push("pass") },
      log: { warn: () => {} },
    });
    await health.gap("gmail_feed", "me@x.com", "warehouse down");
    expect(marks).toEqual([]);
  });

  it("a warehouse that is not deployed yet is quiet and does not clear a gap", async () => {
    let at = 1_000_000;
    const state = new Map<string, { at?: number; gap?: true }>();
    const warns: string[] = [], marks: string[] = [];
    const down = () => Object.assign(new Error("getaddrinfo ENOTFOUND app-warehouse-postgres-1"), { code: "ENOTFOUND" });
    const health = feedHealth({
      sources: { gap: async () => Promise.reject(down()), run: async () => Promise.reject(down()) },
      state: {
        lastPass: (k) => state.get(k)?.at,
        gapOpen: (k) => state.get(k)?.gap === true,
        markGap: (k) => void (marks.push(`gap:${k}`), state.set(k, { gap: true })),
        markPass: (k, t) => void (marks.push(`pass:${k}`), state.set(k, { at: t })),
      },
      log: { warn: () => void warns.push("warn") },
      now: () => at,
    });
    state.set("gmail_feed\0me@x.com", { gap: true }); // a gap was recorded before the warehouse went away
    await health.pass("gmail_feed", "me@x.com");
    // Its recovery row did not land, so the gap stays open and the state is not advanced; no failure log per poll either.
    expect(state.get("gmail_feed\0me@x.com")).toEqual({ gap: true });
    expect(marks).toEqual([]);
    expect(warns).toEqual([]);
    at += 5 * 60_000;

    // A warehouse that answers reports its own failures as before.
    const refused = Object.assign(new Error("boom"), { code: "42P01" });
    const loud = feedHealth({ sources: { gap: async () => Promise.reject(refused), run: async () => Promise.reject(refused) }, state: { lastPass: () => undefined, gapOpen: () => false, markGap: () => {}, markPass: () => {} }, log: { warn: () => void warns.push("loud") }, now: () => at });
    await loud.pass("gmail_feed", "me@x.com");
    await loud.gap("gmail_feed", "me@x.com", "why");
    expect(warns).toEqual(["loud", "loud", "loud"]); // the pass's failure, then the gap's own line and its failed row
  });

  it("no warehouse store makes every call a no-op", async () => {
    const state = new Map<string, { at?: number; gap?: true }>();
    const health = feedHealth({
      state: { lastPass: (k) => state.get(k)?.at, gapOpen: (k) => state.get(k)?.gap === true, markGap: (k) => void state.set(k, { gap: true }), markPass: () => {} },
      log: { warn: () => {} },
    });
    await health.gap("gmail_feed", "me@x.com", "why");
    await health.pass("gmail_feed", "me@x.com");
    expect([...state.keys()]).toEqual([]);
  });
});
