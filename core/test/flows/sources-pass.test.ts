import { HISTORY_ALL_DAYS, type FetchFrom, type FetchResult } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { refuse } from "../../src/kinds/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { until } from "../until.ts";
import { MIN, HOUR, DAY, run, account, replayed } from "../fixtures/sources-pass.ts";
test("first connect takes the live cursor, then reads its history window back announcing it as Day 0", () =>
  run({ historyDays: 7 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 5; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    v.add("c1", "too-old", t0 - 9 * DAY);
    // An item that arrives while the Day 0 walk runs is news, once.
    const arrive = (_: unknown, mode: "live" | "history") => {
      if (mode === "history") v.add("c1", "fresh", s.now().getTime());
      else v.script.unshift(arrive);
      return undefined;
    };
    v.script.push(arrive);
    await s.connect();
    await s.settled();
    const starts = v.log.filter((l) => l.startsWith("start:"));
    // Only a cursor from now: the window before activation is a recovery walk, not a silent baseline.
    expect(starts).toEqual(["start:c1:now"]);
    // The window is the account's activation less its history days.
    const activation = (await s.w.q("select live_since from core.source_accounts where source = 'test' and account = 'acct'"))[0].live_since;
    const floor = new Date(new Date(activation).getTime() - 7 * DAY).toISOString();
    expect(v.log.find((l) => l.includes(":history:"))).toContain(`"since":"${floor}"`);
    expect(new Date((await s.scope()).baseline_from).toISOString()).toBe(floor);
    await s.nextPass();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/fresh", ...[1, 2, 3, 4, 5].map((d) => `acct/message:c1/old${d}`)].sort());
    const bodies = await s.w.q("select body->>'id' as id, body->>'day0' as day0, body->>'recovered' as recovered from events.log where source = 'test' order by position");
    expect(bodies.filter((r) => r.id.includes("old")).every((r) => r.day0 === "true" && r.recovered === "true")).toBe(true);
    expect(bodies.find((r) => r.id.includes("fresh"))?.day0).toBeNull();
  }), 30_000);

test("an all-history scope reads from 1970 as a silent baseline and records where it started", () =>
  run({ historyDays: HISTORY_ALL_DAYS }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("c1", "ancient", t0 - 400 * DAY);
    v.add("c1", "recent", t0 - DAY);
    await s.connect();
    await s.settled();
    const scope = await s.scope();
    expect(Number(scope.history_days)).toBe(-1);
    expect(new Date(scope.baseline_from).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(v.log.filter((l) => l.startsWith("start:c1:"))).toContain("start:c1:1970-01-01T00:00:00.000Z");
    expect(v.log.find((l) => l.includes(":history:"))).toContain('"since":"1970-01-01T00:00:00.000Z"');
    const rows = await s.w.q("select ts, baseline from src_test.message order by ts");
    expect(rows.map((r) => [String(r.ts), r.baseline])).toEqual([["ancient", true], ["recent", true]]);
    expect(await s.events()).toEqual([]);
  }), 30_000);

test("an all-history baseline a disconnect interrupted resumes where it stopped", () =>
  run({ historyDays: HISTORY_ALL_DAYS, pageSize: 2 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let i = 0; i < 5; i++) v.add("c1", `old${i}`, t0 - (400 - i) * DAY);
    // The second baseline page fails, leaving the walk partway through with its cursor kept.
    v.script.push(() => undefined, () => undefined, () => "throw");
    await s.connect();
    await until("the baseline stops partway", async () => {
      const sc = await s.scope();
      return sc.live_run === null && Number(sc.fails) > 0 && sc.state === "history";
    });
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(2);
    await s.api.disconnect(s.w.ws, "test", "acct");
    expect((await s.scope()).state).toBe("retired");
    await s.connect();
    await s.settled();
    const rows = await s.w.q("select ts, baseline from src_test.message order by ts");
    expect(rows.map((r) => [String(r.ts), r.baseline])).toEqual([["old0", true], ["old1", true], ["old2", true], ["old3", true], ["old4", true]]);
    expect(await s.events()).toEqual([]);
  }), 30_000);

test("dead time cursor re-reads with overlap", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b", "c", "d"]) v.add("c1", id, t + 1000);
    // Finish the listing first, so the committed live cursor is the walk's head (no page token).
    await s.nextPass();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/a", "acct/message:c1/b", "acct/message:c1/c", "acct/message:c1/d"]);
    expect((await s.scope()).live.page).toBeUndefined();
    // The dead head cursor restarts from now and owes the gap since its coverage; the recovery walk reads it back.
    v.script.push(() => ({ cursorInvalid: true }));
    await s.nextPass();
    await s.settled();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/a", "acct/message:c1/b", "acct/message:c1/c", "acct/message:c1/d"]);
    // The walk closed no recorded gap, so it leaves no record of its own.
    expect((await s.dispositions()).map((x) => x.outcome)).toEqual(["repaired"]);
    expect(await s.coreEvents("source.resynced")).toEqual([]);
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
    expect(Number((await s.w.q("select count(*) as n from src_meta.ingest_run where status = 'gap'"))[0].n)).toBe(1);
  }), 30_000);

test("a refused page cursor restarts the listing from page 1 with the same head, no relive and no gap", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b", "c"]) v.add("c1", id, t + 1000);
    // Page 2's cursor is refused once: the listing restarts from page 1 with the same head and finishes with every row.
    let refused = false;
    const refusePage = (from: FetchFrom, mode: "live" | "history") => {
      if (mode === "live" && from.page === "2" && !refused) {
        refused = true;
        return { cursorInvalid: true as const };
      }
      v.script.unshift(refusePage);
      return undefined;
    };
    v.script.push(refusePage);
    await s.nextPass();
    await s.settled();
    expect(await s.events()).toEqual(["acct/message:c1/a", "acct/message:c1/b", "acct/message:c1/c"]);
    const sc = await s.scope();
    expect(sc.live.page).toBeUndefined();
    expect(sc.last_error).toBeNull();
    expect(sc.owed_from).toBeNull();
    // No relive and no gap: the walk restarted its page in place with coverage and the head cursor intact.
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(1);
    expect(v.log.filter((l) => l.includes(":history:")).length).toBe(0);
    expect(Number((await s.w.q("select count(*) as n from src_meta.ingest_run where status = 'gap'"))[0].n)).toBe(0);
    expect((await s.dispositions()).map((x) => x.outcome)).toEqual(["repaired"]);
  }), 30_000);

test("a persistent page-cursor refusal backs off without the refused page tokens wedging later passes", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b"]) v.add("c1", id, t + 1000);
    // Every fresh page 1 answers with the same page cursor, and the vendor refuses it every time.
    const refusePage = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode !== "live") return undefined;
      v.script.unshift(refusePage);
      if (from.page !== undefined) return { cursorInvalid: true as const };
      return { page: { items: [], done: false, next: { kind: "time" as const, high: new Date(t + 1000).toISOString(), page: "1" } } };
    };
    v.script.push(refusePage);
    await s.nextPass();
    const sc = await s.scope();
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBeNull();
    expect(sc.live_run).toBeNull();
    expect(sc.page_refusals).toEqual([{ walk: "live", page: "1", refusals: 2 }]);
    expect(new Date(sc.next_at).getTime()).toBeGreaterThan(s.now().getTime() + MIN);
    // A refused page never relives the head or records a gap.
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(1);
    expect(Number((await s.w.q("select count(*) as n from src_meta.ingest_run where status = 'gap'"))[0].n)).toBe(0);
    // The refusal is recorded on the non-error pass, and the scope is not a failing source.
    const row = (await s.w.q("select error, status, detail from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' order by finished_at desc, id desc limit 1"))[0];
    expect(row).toMatchObject({ error: null, status: null });
    expect(String(row.detail)).toContain("the vendor refused the page cursor 1");
    const fleet = await s.w.tx((x) => fleetStatus(x.tx, x.ws, s.now()));
    expect(fleet.failing_sources.items.map((r) => r.scope)).not.toContain("c1");
    expect(fleet.incomplete_sources.items.map((r) => r.scope)).not.toContain("acct/c1");
    // A later pass after the backoff is not wedged: once the vendor answers, the listing completes and clears the refusal.
    v.script.length = 0;
    s.w.clock.offsetMs += HOUR + 2 * MIN;
    await s.nextPass();
    expect(await s.events()).toEqual(["acct/message:c1/a", "acct/message:c1/b"]);
    expect(await s.scope()).toMatchObject({ fails: 0, last_error: null, page_refusals: [] });
  }), 30_000);

test("a replay recorded during a live page-cursor refusal keeps its backoff", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b"]) v.add("c1", id, t + 1000);
    const refuse = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      v.script.unshift(refuse);
      if (mode !== "live") return undefined;
      if (from.page !== undefined) return { cursorInvalid: true as const };
      return { page: { items: [], done: false, next: { kind: "time" as const, high: new Date(t + 1000).toISOString(), page: "1" } } };
    };
    v.script.push(refuse);
    await s.nextPass();
    const held = await s.scope();
    const until = new Date(held.next_at).getTime();
    expect(until).toBeGreaterThan(s.now().getTime());
    expect(held.page_refusals).toEqual([{ walk: "live", page: "1", refusals: 2 }]);
    const runs = Number(held.runs);
    const fetches = v.log.filter((l) => l.startsWith("fetch:")).length;
    const from = new Date(s.now().getTime() - HOUR).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    const owing = await s.scope();
    expect(owing.owed_from).not.toBeNull();
    expect(new Date(owing.next_at).getTime()).toBe(until);
    await s.api.due();
    expect(Number((await s.scope()).runs)).toBe(runs);
    expect(v.log.filter((l) => l.startsWith("fetch:")).length).toBe(fetches);
    v.script.length = 0;
    s.w.clock.offsetMs += Math.max(0, until - s.now().getTime()) + 1000;
    await s.settled();
    expect((await s.scope()).owed_from).toBeNull();
  }), 30_000);

test("a restarted listing's fresh page 1 cursor gets its own single restart", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    let fresh = 0;
    let refused1 = false;
    let refused2 = false;
    const page = (cursor?: string): FetchResult => ({ page: { items: [], done: cursor === undefined, ...(cursor === undefined ? {} : { next: { kind: "time" as const, high: s.now().toISOString(), page: cursor } }) } });
    const refuseEach = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode !== "live") return undefined;
      v.script.unshift(refuseEach);
      if (from.page === undefined) {
        fresh++;
        return page(fresh === 3 ? undefined : fresh === 1 ? "c1" : "c2");
      }
      if (from.page === "c1" && !refused1) { refused1 = true; return { cursorInvalid: true as const }; }
      if (from.page === "c2" && !refused2) { refused2 = true; return { cursorInvalid: true as const }; }
      return page(undefined);
    };
    v.script.push(refuseEach);
    await s.nextPass();
    const sc = await s.scope();
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBeNull();
    expect(sc.page_refusals).toEqual([]);
    expect([fresh, refused1, refused2]).toEqual([3, true, true]);
    expect((await s.dispositions()).map((x) => x.outcome)).toEqual(["repaired", "repaired"]);
  }), 30_000);

test("a listing that alternates refused page tokens backs off rather than restarting forever", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    let fresh = 0;
    const refuse = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode !== "live") return undefined;
      v.script.unshift(refuse);
      if (from.page !== undefined) return { cursorInvalid: true as const };
      fresh++;
      return { page: { items: [], done: false, next: { kind: "time" as const, high: s.now().toISOString(), page: fresh % 2 === 1 ? "a" : "b" } } };
    };
    v.script.push(refuse);
    await s.nextPass();
    const sc = await s.scope();
    // The listing alternated a, b, a: each refused token restarted once, and the repeated a backed the scope off.
    expect(fresh).toBe(3);
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBeNull();
    expect(new Date(sc.next_at).getTime()).toBeGreaterThan(s.now().getTime() + MIN);
    expect(sc.page_refusals).toEqual([{ walk: "live", page: "a", refusals: 2 }, { walk: "live", page: "b", refusals: 1 }]);
  }), 30_000);

test("a listing that refuses a fresh page token on every restart hits the restart bound and backs off", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    let fresh = 0;
    const refuse = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode !== "live") return undefined;
      v.script.unshift(refuse);
      if (from.page !== undefined) return { cursorInvalid: true as const };
      fresh++;
      return { page: { items: [], done: false, next: { kind: "time" as const, high: s.now().toISOString(), page: `t${fresh}` } } };
    };
    v.script.push(refuse);
    await s.nextPass();
    const sc = await s.scope();
    // Four distinct tokens restarted the listing; the fifth hit the bound and backed the scope off.
    expect(fresh).toBe(5);
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBeNull();
    expect(new Date(sc.next_at).getTime()).toBeGreaterThan(s.now().getTime() + MIN);
    expect(sc.page_refusals).toHaveLength(4);
    expect(sc.page_refusals).toContainEqual({ walk: "live", page: "t5", refusals: 2 });
  }), 30_000);

test("a page restart attempt survives a pass that yields before retrying the refused cursor", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t = s.now().getTime();
    for (const id of ["a", "b"]) v.add("c1", id, t + 1000);
    // Page 2's cursor is always refused, and each restarted listing yields on page 1 (a paced walk) so the pass ends before
    // page 2 is read again. The restart attempt persists across the pass, so the next refusal fails and backs off instead of
    // restarting again every pass.
    let refused = 0;
    const refusePage = (from: FetchFrom, mode: "live" | "history") => {
      v.script.unshift(refusePage);
      if (mode !== "live") return undefined;
      if (from.page !== undefined) {
        refused++;
        return { cursorInvalid: true as const };
      }
      if (refused > 0) return { page: { items: [], done: false, next: { kind: "time" as const, high: s.now().toISOString(), page: "1" }, yieldMs: MIN } };
      return undefined;
    };
    v.script.push(refusePage);
    await s.nextPass();
    expect(refused).toBe(1);
    expect((await s.scope()).fails).toBe(0);
    await s.nextPass();
    const sc = await s.scope();
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBeNull();
    expect(sc.live_run).toBeNull();
    expect(sc.page_refusals).toEqual([{ walk: "live", page: "1", refusals: 2 }]);
    expect(new Date(sc.next_at).getTime()).toBeGreaterThan(s.now().getTime() + MIN);
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(1);
    expect((await s.dispositions()).map((x) => x.outcome)).toEqual(["repaired"]);
  }), 30_000);

test("a refused history page cursor restarts the walk inside the same frozen range", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t0 = s.now().getTime();
    for (const [id, days] of [["old1", 3], ["old2", 2], ["old3", 1]] as const) v.add("c1", id, t0 - days * DAY);
    const from = new Date(t0 - 5 * DAY).toISOString();
    v.log.length = 0;
    let refused = false;
    const refusePage = (from: FetchFrom, mode: "live" | "history") => {
      if (mode === "history" && from.page === "1" && !refused) {
        refused = true;
        return { cursorInvalid: true as const };
      }
      v.script.unshift(refusePage);
      return undefined;
    };
    v.script.push(refusePage);
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.api.due();
    await replayed(s);
    expect(await s.events()).toEqual(["acct/message:c1/old1", "acct/message:c1/old2", "acct/message:c1/old3"]);
    // Every page, before and after the restart, reads the same walk range; the head was never replaced.
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(1);
    expect(walked.every((l) => l.includes(`"since":"${from}"`))).toBe(true);
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(0);
  }), 30_000);

test("a baseline history page-cursor refusal waits on the history clock without delaying live polling", () =>
  run({ historyDays: HISTORY_ALL_DAYS, pageSize: 1 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let i = 0; i < 3; i++) v.add("c1", `old${i}`, t0 - (400 - i) * DAY);
    const refuse = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      v.script.unshift(refuse);
      return mode === "history" && from.page !== undefined ? { cursorInvalid: true as const } : undefined;
    };
    v.script.push(refuse);
    await s.connect();
    const held = await until("the baseline waits on the history clock", async () => {
      const sc = await s.scope();
      return sc.live_run === null && sc.history_retry_at !== null && sc.page_refusals.some((r: { walk: string; refusals: number }) => r.walk === "history" && r.refusals >= 2) ? sc : undefined;
    });
    const liveWait = new Date(held.next_at).getTime() - s.now().getTime();
    const historyWait = new Date(held.history_retry_at).getTime() - s.now().getTime();
    expect(held.state).toBe("history");
    expect(held.page_refusals).toContainEqual({ walk: "history", page: "1", refusals: 2 });
    expect(liveWait).toBeGreaterThan(0);
    expect(historyWait).toBeGreaterThan(liveWait);
    const liveBefore = v.log.filter((l) => l.includes(":live:")).length;
    const historyBefore = v.log.filter((l) => l.includes(":history:")).length;
    s.w.clock.offsetMs += liveWait + 1000;
    await s.api.due();
    await until("live polls during the baseline backoff", async () => v.log.filter((l) => l.includes(":live:")).length > liveBefore && (await s.scope()).live_run === null);
    expect(v.log.filter((l) => l.includes(":history:")).length).toBe(historyBefore);
    // A successful live page carries its own cursor, not the baseline walk's longer wait.
    expect((await s.scope()).page_refusals).toContainEqual({ walk: "history", page: "1", refusals: 2 });
    v.script.length = 0;
    const remaining = new Date(held.history_retry_at).getTime() - s.now().getTime();
    expect(remaining).toBeGreaterThan(0);
    s.w.clock.offsetMs += remaining + 1000;
    await s.api.due();
    await until("the baseline retries at its own clock", async () => v.log.filter((l) => l.includes(":history:")).length > historyBefore && (await s.scope()).live_run === null);
  }), 30_000);

test("a vendor that refuses every history page cursor backs off the owed walk and leaves live alone", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const t0 = s.now().getTime();
    for (const [id, days] of [["old1", 3], ["old2", 2]] as const) v.add("c1", id, t0 - days * DAY);
    const from = new Date(t0 - 5 * DAY).toISOString();
    const refusePage = (f: FetchFrom, mode: "live" | "history") => {
      v.script.unshift(refusePage);
      return mode === "history" && f.page !== undefined ? { cursorInvalid: true as const } : undefined;
    };
    v.script.push(refusePage);
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.api.due();
    await until("the owed walk backs off", async () => {
      const cur = await s.scope();
      return cur.live_run === null && (cur.resync?.fails ?? 0) >= 1;
    });
    const sc = await s.scope();
    expect(sc.state).toBe("history");
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBe("the vendor refused the page cursor 1");
    expect(sc.resync).toMatchObject({ from, owed: true, fails: 1 });
    expect(sc.resync.retryAt).toBeDefined();
    expect(sc.live_run).toBeNull();
  }), 30_000);

test("a live page run cut off mid-way still moves coverage to where it began once a later pass finishes it", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const before = new Date((await s.scope()).covered_to).getTime();
    s.w.clock.offsetMs += 2 * MIN;
    const began = s.now().getTime();
    for (const id of ["a", "b", "c"]) v.add("c1", id, began + 1000);
    // The first page commits; the pass dies on the second, and the next pass resumes the run from its committed page.
    v.script.push(() => undefined, () => "throw" as const);
    await s.api.due();
    await until("the pass died mid-run", async () => (await s.scope()).fails === 1 && (await s.scope()).live_run === null);
    expect((await s.scope()).live.page).toBeDefined();
    await s.nextPass();
    const sc = await s.scope();
    expect(sc.live.page).toBeUndefined();
    expect(new Date(sc.covered_to).getTime()).toBeGreaterThan(before);
    // Where the run began (its first page's read), not where the pass that finished it began.
    expect(new Date(sc.covered_to).getTime()).toBeLessThan(began + MIN);
  }), 30_000);

test("a dead token cursor restarts from now and owes the gap since its coverage", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    v.add("c1", "m1", T - MIN);
    v.add("c1", "m5", T + 5 * MIN);
    v.add("c1", "m20", T + 20 * MIN);
    s.w.clock.offsetMs += 30 * MIN;
    // An item lands inside the owed range while the recovery walk pages: the walk still reads it.
    let added = false;
    const during = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && !added) {
        added = true;
        v.add("c1", "during", T + 25 * MIN);
      }
      if (!added) v.script.unshift(during);
      return undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), during);
    await s.nextPass();
    await s.settled();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/during", "acct/message:c1/m1", "acct/message:c1/m20", "acct/message:c1/m5"]);
    // A fresh token from now replaced the dead one; the walk read from the coverage boundary less the overlap.
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked[0]).toContain(`"since":"${new Date(T - 10 * MIN).toISOString()}"`);
    expect((await s.scope()).live.repair).toBeUndefined();
  }), 30_000);

test("a crash mid-walk resumes the recovery walk at its page, never from now", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    for (const [id, dt] of [["r1", MIN], ["r2", 2 * MIN], ["r3", 3 * MIN]] as const) v.add("c1", id, T + dt);
    s.w.clock.offsetMs += 30 * MIN;
    // The dead cursor, then the walk reads two pages and the third fetch crashes. The pass that met the dead cursor
    // commits its replacement and the debt, and walks it on.
    let history = 0;
    const crash = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && ++history === 3) return "throw" as const;
      v.script.unshift(crash);
      return undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), crash);
    await until("the walk stops mid-range", async () => ((await s.scope()).resync?.fails ?? 0) >= 1 || (await s.nextPass(), false));
    // The walk's failure is its own: the live read is not counted as failing.
    expect((await s.scope()).fails).toBe(0);
    expect((await s.scope()).history.page).toBe("2");
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    expect((await s.events()).sort()).toEqual(["acct/message:c1/r1", "acct/message:c1/r2", "acct/message:c1/r3"]);
    expect(v.log.filter((l) => l.includes(":history:")).at(-1)).toContain('"page":"2"');
    expect(v.log.filter((l) => l === "start:c1:now").length).toBe(2);
  }), 30_000);
test("debt that comes while a walk waits out its retry waits with it, and the walk's end claims it", () =>
  run({ cursor: "token", overlapMs: 10 * MIN, pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    s.w.clock.offsetMs += 30 * MIN;
    await s.nextPass();
    const T = new Date((await s.scope()).covered_to).getTime();
    v.add("c1", "r1", T + MIN);
    s.w.clock.offsetMs += 30 * MIN;
    // The dead cursor owes the gap; every history fetch of its walk fails, so the walk waits out its own retry.
    const refuse = (_: unknown, mode: "live" | "history") => {
      v.script.unshift(refuse);
      return mode === "history" ? ("throw" as const) : undefined;
    };
    v.script.push(() => ({ cursorInvalid: true }), refuse);
    await until("the walk waits out its retry", async () => (await s.scope()).resync?.retryAt !== undefined || (await s.nextPass(), false));
    const retryAt = Date.parse((await s.scope()).resync.retryAt);
    // New debt meanwhile (an agent's replay) is owed beside the walk, not due before it.
    const from = new Date(T - HOUR).toISOString();
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    await s.nextPass();
    const held = await s.scope();
    expect(held.owed_from).not.toBeNull();
    expect(new Date(held.next_at).getTime()).toBeGreaterThan(s.now().getTime());
    expect(new Date(held.next_at).getTime()).toBeLessThanOrEqual(Math.max(retryAt, s.now().getTime() + 60_000));
    // The vendor recovers: the walk ends, its end claims the new debt, and everything owed is read once.
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    expect((await s.scope()).owed_from).toBeNull();
    expect((await s.scope()).resync).toBeNull();
    expect(await s.events()).toEqual(["acct/message:c1/r1"]);
  }), 30_000);
test("a live scope gets no Day 0 from a later history-days change: the owe is first-connect only", () =>
  run({}, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("c1", "old", t0 - 3 * DAY);
    await s.connect();
    await s.settled();
    v.scopes = [{ scope: "c1", retire: "keep", historyDays: 7, requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    await s.nextPass();
    const row = await s.scope();
    expect([Number(row.history_days), row.owed_from, row.resync]).toEqual([7, null, null]);
    expect(await s.events()).toEqual([]);
  }), 30_000);
// A channel created an hour after activation, with a message in it before the kernel learns of it: owed from its creation and
// announced as news, with a bounded window or with all history.
for (const [name, historyDays] of [["a scope the vendor created after activation owes from its creation, announced as news, never Day 0", undefined], ["an all-history scope still owes a scope the vendor created after activation", HISTORY_ALL_DAYS]] as const) {
  test(name, () =>
    run(historyDays === undefined ? {} : { historyDays }, async (s, v) => {
      await s.connect();
      await s.idle();
      const activation = new Date((await s.scope()).live_since).getTime();
      s.w.clock.offsetMs += 2 * HOUR;
      const created = activation + HOUR;
      v.add("c2", "early", created + MIN);
      v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"], created: new Date(created).toISOString() }];
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect(new Date((await s.scope("c2")).owed_from).getTime()).toBe(created);
      await until("c2's walk read its debt", async () => ((await s.scope("c2")).state === "live" && (await s.scope("c2")).owed_from === null && (await s.scope("c2")).resync === null) || (await s.nextPass(), false));
      const [early] = await s.w.q("select body->>'recovered' as recovered, body->>'day0' as day0 from events.log where source = 'test' and body->>'id' like '%early%'");
      expect(early).toEqual({ recovered: "true", day0: null });
    }), 30_000);
}
test("only the unlistable range is exposed", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    const lost = { from: new Date(live - 3 * HOUR).toISOString(), to: new Date(live - HOUR).toISOString() };
    v.script.push(() => ({ page: { items: [], done: true, lost: [lost] } }));
    await s.nextPass();
    const d = await s.dispositions();
    expect(d.map((x) => [x.outcome, x.detail])).toEqual([["window_expired", lost]]);
    expect((await s.coreEvents("source.resync_needed")).length).toBe(1);
    expect((await s.scope()).state).toBe("live");
    v.add("c1", "gap1", live - 2 * HOUR);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(lost.from);
    await s.settled();
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(0);
    expect(walked.every((l) => l.includes(`"since":"${lost.from}"`))).toBe(true);
    // The owed range is announced as it is read back.
    expect(await s.events()).toEqual(["acct/message:c1/gap1"]);
    expect((await s.dispositions()).find((x) => x.outcome === "window_expired")?.resolved_at).not.toBeNull();
  }), 30_000);

test("a resync owes the lost range, announces it once and survives a crash mid-walk", () =>
  run({ pageSize: 1 }, async (s, v) => {
    await s.connect();
    await s.idle();
    const live = new Date((await s.scope()).live_since).getTime();
    // The live cursor moves well past the range before the vendor reports it lost, so only the resync can read it.
    s.w.clock.offsetMs += 3 * HOUR;
    await s.nextPass();
    const lost = { from: new Date(live + MIN).toISOString(), to: new Date(live + 10 * MIN).toISOString() };
    for (const [id, dt] of [["x1", 2 * MIN], ["x2", 3 * MIN], ["x3", 4 * MIN]] as const) v.add("c1", id, live + dt);
    v.script.push(() => ({ page: { items: [], done: true, lost: [lost] } }));
    await s.nextPass();
    // Armed before the resync: the walk's second page fetch crashes, whenever the scheduler claims the pass.
    let historyFetches = 0;
    const crash = (_: unknown, mode: "live" | "history") => {
      if (mode === "history" && ++historyFetches === 2) return "throw" as const;
      v.script.unshift(crash);
      return undefined;
    };
    v.script.push(crash);
    await s.api.resync(s.w.ws, "test", "acct", "c1");
    await until("the walk stops mid-range", async () => ((await s.scope()).resync?.fails ?? 0) >= 1 || (await s.nextPass(), false));
    const held = await s.scope();
    expect(held.resync).toMatchObject({ from: lost.from, owed: true });
    // The failing walk keeps its own clock: live reads go on meanwhile.
    expect(held.state).toBe("history");
    v.script.length = 0;
    s.w.clock.offsetMs += 2 * HOUR;
    await s.settled();
    const walked = v.log.filter((l) => l.includes(":history:"));
    expect(walked.length).toBeGreaterThan(2);
    expect(walked.every((l) => l.includes(`"since":"${lost.from}"`))).toBe(true);
    expect((await s.events()).sort()).toEqual(["acct/message:c1/x1", "acct/message:c1/x2", "acct/message:c1/x3"]);
    expect((await s.coreEvents("source.resynced")).length).toBe(1);
    expect((await s.dispositions()).find((x) => x.outcome === "window_expired")?.resolved_at).not.toBeNull();
  }), 30_000);

test("an unread history completion ends the walk without resyncing or resolving the open gap", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const held = (await s.scope("c1")).live;
    const live = new Date((await s.scope("c1")).live_since).getTime();
    const open = { from: new Date(live - 3 * HOUR).toISOString(), to: new Date(live - HOUR).toISOString(), why: "no reader can read the conversation" };
    // A live reach records a range the vendor can no longer list; the held cursor stays put and the gap stays open for Resync.
    v.script.push(() => ({ page: { items: [], done: true, unread: true, lost: [open] } }));
    await s.nextPass("c1");
    expect((await s.scope("c1")).live).toEqual(held);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    // The recovery walk ends unread, still reporting a range it could not list.
    const lost = { from: new Date(live - 2 * HOUR).toISOString(), to: new Date(live - 90 * MIN).toISOString(), why: "access was revoked" };
    const unreadHistory = (_from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode !== "history") {
        v.script.unshift(unreadHistory);
        return undefined;
      }
      return { page: { items: [], done: true, unread: true, lost: [lost] } };
    };
    v.script.push(unreadHistory);
    await s.settled("c1");
    const sc = await s.scope("c1");
    expect(sc).toMatchObject({ state: "live", history: null, resync: null, owed_from: null, fails: 0, last_error: null });
    // No resync was claimed and no gap was resolved, while the page's own lost range was recorded.
    expect(await s.coreEvents("source.resynced")).toEqual([]);
    expect((await s.dispositions()).map((d) => d.outcome)).not.toContain("resynced");
    const gaps = (await s.dispositions()).filter((d) => d.outcome === "window_expired");
    expect(gaps).toHaveLength(2);
    expect(gaps.every((d) => d.resolved_at === null)).toBe(true);
    expect(gaps.map((d) => [d.detail.from, d.detail.to])).toEqual(expect.arrayContaining([[open.from, open.to], [lost.from, lost.to]]));
    expect((await s.coreEvents("source.resync_needed")).map((r) => r.body)).toMatchObject([
      { source: "test", account: "acct", scope: "c1", from: open.from, to: open.to },
      { source: "test", account: "acct", scope: "c1", from: lost.from, to: lost.to },
    ]);
    // The finished walk leaves the scope out of both fleet lists.
    const fleet = await s.w.tx((x) => fleetStatus(x.tx, x.ws, s.now()));
    expect(fleet.incomplete_sources.items.map((r) => r.scope)).not.toContain("acct/c1");
    expect(fleet.failing_sources.items.map((r) => r.scope)).not.toContain("c1");
  }), 30_000);

test("an unread history completion records its older range so a resync recovers it", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const live = new Date((await s.scope("c1")).live_since).getTime();
    // Move the live cursor past the older range, so only a recovery walk can read it back.
    s.w.clock.offsetMs += 2 * HOUR;
    await s.nextPass("c1");
    const olderFrom = new Date(live - 3 * HOUR).toISOString();
    const newer = { from: new Date(live + HOUR).toISOString(), to: new Date(live + 2 * HOUR).toISOString(), why: "no reader can read the conversation" };
    const walked = { from: "", to: "" };
    // The live reach marks the conversation inaccessible from the live cursor; the older recovery walk ends unread and
    // still reports its walked range, as Slack does once the gap is marked.
    const reach = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
      if (mode === "live") return { page: { items: [], done: true, unread: true, lost: [newer], state: { set: { inaccessible: [new Date(s.now()).toISOString()] } } } };
      if (!("since" in from)) throw new Error("a history fetch has a time range");
      walked.from = from.since;
      walked.to = "until" in from ? from.until : new Date(s.now()).toISOString();
      return { page: { items: [], done: true, unread: true, lost: [{ from: walked.from, to: walked.to, why: "no reader can read the conversation" }] } };
    };
    v.script.push(reach, reach);
    // Owe an older range: the next pass claims it into a recovery walk after the live reach.
    await s.api.gap(s.w.ws, "test", "acct", ["c1"], new Date(olderFrom));
    await s.nextPass("c1");
    const sc = await s.scope("c1");
    expect(sc).toMatchObject({ state: "live", history: null, resync: null, owed_from: null, fails: 0, last_error: null });
    expect(walked).toEqual({ from: olderFrom, to: expect.any(String) });
    const gaps = (await s.dispositions()).filter((d) => d.outcome === "window_expired");
    expect(gaps).toHaveLength(2);
    expect(gaps.every((d) => d.resolved_at === null)).toBe(true);
    expect(gaps.map((d) => [d.detail.from, d.detail.to])).toEqual(expect.arrayContaining([[newer.from, newer.to], [walked.from, walked.to]]));
    // Resync starts from the older walked range, not only the newer live gap, and resolves both once it reads them.
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect(new Date((await s.scope("c1")).owed_from).toISOString()).toBe(olderFrom);
    await s.settled("c1");
    expect((await s.coreEvents("source.resynced")).length).toBe(1);
    expect((await s.dispositions()).filter((d) => d.outcome === "window_expired").every((d) => d.resolved_at !== null)).toBe(true);
  }), 30_000);
test("a resync on an empty live scope starts the history walk", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle();
    expect((await s.scope()).state).toBe("live");
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(0);
    const t0 = s.now().getTime();
    for (let d = 1; d <= 3; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await s.api.due();
    await until("the rebuild walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    expect(Number((await s.w.q("select count(*) as n from src_test.message where baseline"))[0].n)).toBe(3);
    expect(await s.events()).toEqual([]);
    expect(await s.coreEvents("source.resynced")).toHaveLength(1);
  }), 30_000);

test("connect, disconnect and reconnect run through the scheduler", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"] }] }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await s.idle("c2");
    expect((await s.scope("c2")).state).toBe("live");
    v.add("c2", "one", s.now().getTime() + 1000);
    await s.nextPass("c2");
    expect(await s.events()).toEqual(["acct/message:c2/one"]);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("c2")).state).toBe("retired");
    const retiredRuns = Number((await s.scope("c2")).runs);
    s.w.clock.offsetMs += 5 * MIN;
    await s.api.due();
    expect(Number((await s.scope("c2")).runs)).toBe(retiredRuns);
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "c2", retire: "keep", requiredBy: ["intake"] }];
    await s.api.reconcile(s.w.ws, "test", "acct");
    await until("c2 restarts", async () => (await s.scope("c2")).state === "live" && Number((await s.scope("c2")).runs) > retiredRuns && (await s.scope("c2")).live_run === null);
    await s.api.disconnect(s.w.ws, "test", "acct");
    expect((await s.w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["retired", "retired"]);
    // The hourly reconcile never restarts a disconnected account.
    expect(await s.api.reconcile(s.w.ws, "test", "acct")).toMatchObject({ kind: "refused" });
    expect((await s.w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["retired", "retired"]);
    const gone = s.now().getTime();
    v.add("c1", "while-away", gone + 1000);
    s.w.clock.offsetMs += 10 * MIN;
    await s.connect();
    await s.idle("c1");
    v.add("c1", "after", s.now().getTime() + 1000);
    await s.nextPass("c1");
    // What arrived while the account was away is owed from its last proven coverage and read back once, announced.
    await s.settled("c1");
    expect((await s.events()).sort()).toEqual(["acct/message:c1/after", "acct/message:c1/while-away", "acct/message:c2/one"]);
    expect((await s.w.q("select baseline from src_test.message where ts = 'while-away'"))[0].baseline).toBe(false);
    expect((await s.w.q("select live from core.source_accounts"))[0].live).toBe(true);
    // An account imported with live = false gets no pass after a reconnect.
    await s.w.db.owner.pool.query("update core.source_accounts set live = false");
    await s.connect();
    s.w.clock.offsetMs += HOUR;
    const runs = Number((await s.scope("c1")).runs);
    const fetches = v.log.filter((l) => l.startsWith("fetch:")).length;
    await s.api.due();
    expect(Number((await s.scope("c1")).runs)).toBe(runs);
    expect(v.log.filter((l) => l.startsWith("fetch:")).length).toBe(fetches);
  }), 30_000);

test("an incomplete scope listing keeps existing scopes under its preserved names or prefixes and settles them on a later listing", () =>
  run(
    {
      scopes: [
        { scope: "keep:a", retire: "keep", requiredBy: ["intake"] },
        { scope: "keep:b", retire: "keep", requiredBy: ["intake"] },
        { scope: "keep:b2", retire: "keep", requiredBy: ["intake"] },
        { scope: "pref:x", retire: "keep", requiredBy: ["intake"] },
        { scope: "gone:c", retire: "keep", requiredBy: ["intake"] },
      ],
    },
    async (s, v) => {
      await s.connect();
      for (const scope of ["keep:a", "keep:b", "keep:b2", "pref:x", "gone:c"]) await s.idle(scope);
      const declared = v.scopes;
      v.calls.scopes = async () => ({ scopes: declared.filter((d) => d.scope === "keep:a"), preserve: [{ scope: "keep:b" }, { scope: "pref:" }] });
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("keep:a")).state).toBe("live");
      expect((await s.scope("keep:b")).state).toBe("live");
      expect((await s.scope("pref:x")).state).toBe("live");
      expect((await s.scope("keep:b2")).state).toBe("retired");
      expect((await s.scope("gone:c")).state).toBe("retired");
      // A complete listing without keep:b or pref:x now retires both.
      v.calls.scopes = async () => ({ scopes: declared.filter((d) => d.scope === "keep:a"), preserve: [] });
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("keep:b")).state).toBe("retired");
      expect((await s.scope("pref:x")).state).toBe("retired");
    },
  ), 30_000);

test("a preserved scope still retires when the owner's ingestion policy no longer needs it", () =>
  run(
    {
      bulk: true,
      scopes: [
        { scope: "keep:a", retire: "keep", requiredBy: ["intake"] },
        { scope: "bulk:a", retire: "keep" },
      ],
    },
    async (s, v) => {
      await s.connect();
      await s.idle("keep:a");
      await s.idle("bulk:a");
      s.needs.bulk = false;
      // Overlapping policies disagree: an exact scope still needed by a feature stays even when a broad prefix is bulk-only.
      v.calls.scopes = async () => ({ scopes: [], preserve: [{ scope: "keep:", requiredBy: [] }, { scope: "keep:a", requiredBy: ["intake"] }, { scope: "bulk:a", requiredBy: [] }] });
      await s.api.reconcile(s.w.ws, "test", "acct");
      // Bulk ingest is off and no app declares the source: the bulk-only scope goes, the feature's stays.
      expect((await s.scope("keep:a")).state).toBe("live");
      expect((await s.scope("bulk:a")).state).toBe("retired");
      s.needs.features.delete("intake");
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("keep:a")).state).toBe("retired");
    },
  ), 30_000);

test("a preserved scope another policy still needs stays even when its own declaration is filtered out", () =>
  run(
    {
      scopes: [{ scope: "keep:a", retire: "keep", requiredBy: ["intake"] }],
    },
    async (s, v) => {
      await s.connect();
      await s.idle("keep:a");
      // One listing declares keep:a for bulk ingest only; an incomplete overlapping listing preserves it for intake.
      v.calls.scopes = async () => ({ scopes: [{ scope: "keep:a", retire: "keep", requiredBy: [] }], preserve: [{ scope: "keep:a", requiredBy: ["intake"] }] });
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("keep:a")).state).toBe("live");
      // A complete listing that no longer needs it retires it as bulk-dropped.
      v.calls.scopes = async () => [{ scope: "keep:a", retire: "keep", requiredBy: [] }];
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("keep:a")).state).toBe("retired");
    },
  ), 30_000);

test("a scope missed by an incomplete first listing still owes Day 0 when a later listing declares it", () =>
  run(
    {
      historyDays: 7,
      scopes: [
        { scope: "c1", retire: "keep", requiredBy: ["intake"] },
        { scope: "c2", retire: "keep", requiredBy: ["intake"] },
      ],
    },
    async (s, v) => {
      const t0 = s.now().getTime();
      v.add("c1", "old1", t0 - 3 * DAY);
      v.add("c2", "old2", t0 - 3 * DAY);
      const declared = [...v.scopes];
      v.calls.scopes = async () => ({ scopes: declared.filter((d) => d.scope === "c1"), preserve: [{ scope: "c2", requiredBy: ["intake"] }] });
      await s.connect();
      const activation = new Date((await s.w.q("select live_since from core.source_accounts where source = 'test' and account = 'acct'"))[0].live_since);
      const floor = new Date(activation.getTime() - 7 * DAY).toISOString();
      expect(new Date((await s.scope("c1")).baseline_from).toISOString()).toBe(floor);
      expect(await s.scope("c2")).toBeUndefined();
      // The listing recovers: c2 is declared and still owes the account's Day-0 window.
      v.calls.scopes = async () => declared;
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect(new Date((await s.scope("c2")).owed_from).toISOString()).toBe(floor);
      expect(new Date((await s.scope("c2")).baseline_from).toISOString()).toBe(floor);
      await s.settled("c2");
      const old2 = (await s.w.q("select body->>'day0' as day0, body->>'recovered' as recovered from events.log where source = 'test' and body->>'id' like '%old2'"))[0];
      expect(old2).toEqual({ day0: "true", recovered: "true" });
    },
  ), 30_000);

test("rate limit honours Retry-After, and plain failures in a row back off from the cadence, doubling", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    v.script.push(() => ({ rateLimited: { retryAfterMs: 2 * HOUR } }));
    await s.nextPass();
    const sc = await s.scope();
    const wait = new Date(sc.next_at).getTime() - s.now().getTime();
    expect(wait).toBeGreaterThan(2 * HOUR - MIN);
    // A rate limit is the vendor's pacing, not a failure in a row: it is shown, and does not back the scope off.
    expect(sc.fails).toBe(0);
    expect(sc.last_error).toBe("rate limited");
    // The failed pass records the retry deadline it scheduled, so a fleet read does not call a vendor's wait a stall.
    const retry = (await s.w.q("select next_at < $1 as early from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' and error is not null order by finished_at desc limit 1", [s.now()]))[0];
    expect(retry.early).toBe(false);
    v.script.push(() => "throw");
    s.w.clock.offsetMs += 2 * HOUR + 2 * MIN;
    await s.api.due();
    // Plain failures in a row back the scope off from its cadence (a minute here), doubling each time, to an hour.
    const failedAt = async (fails: number) => {
      await until(`failure ${fails}`, async () => (await s.scope()).fails === fails && (await s.scope()).live_run === null);
      return new Date((await s.scope()).next_at).getTime() - s.now().getTime();
    };
    const within = (wait: number, wantMs: number) => {
      expect(wait).toBeGreaterThan(wantMs / 2);
      expect(wait).toBeLessThanOrEqual(wantMs);
    };
    within(await failedAt(1), MIN);
    for (const [fails, wantMs] of [[2, 2 * MIN], [3, 4 * MIN]] as const) {
      v.script.push(() => "throw");
      s.w.clock.offsetMs += wantMs;
      await s.api.due();
      within(await failedAt(fails), wantMs);
    }
    await s.w.q("update core.source_scopes set fails = 29 where scope = 'c1'");
    v.script.push(() => "throw");
    s.w.clock.offsetMs += 5 * MIN;
    await s.api.due();
    // The cap: an hour, less only the real time between the failure and this read.
    expect(await failedAt(30)).toBeGreaterThan(HOUR - 2 * MIN);
  }), 30_000);
