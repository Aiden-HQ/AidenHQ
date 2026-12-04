import { expect, it, vi } from "bun:test";
import { ownersPage } from "../src/adapter.js";
import { DDL, selected, syncKind, syncObject, syncReference } from "../src/sources.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

// The writer side against a fake store: what lands, with which baseline flag, and how the cursor moves (the SQL itself is the
// shared source-store's, smoke-run on postgres in the other source writers).
function fakeStore() {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const gaps: { source: string; scope: string; why: string }[] = [];
  const order: string[] = []; // "run"/"gap", in write order: the gap must land after the pass row the SDK's run writes in its finally
  const passes: Record<string, any>[] = []; // the pass each run hands its fn: what the SDK writes as the run's counters
  const store = {
    migrate: async () => undefined,
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null }),
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    run: async (source: string, scope: string, fn: (pass: Record<string, any>) => Promise<number>) => {
      const pass = {};
      passes.push(pass);
      try { return await fn(pass); } finally { order.push("run"); }
    },
    gap: async (source: string, scope: string, why: string) => void (gaps.push({ source, scope, why }), order.push("gap")),
  };
  return { store: store as unknown as SourceStore, writes, scopes, gaps, order, passes };
}
const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
// HubSpot's search answer as seen live: numeric ids, `total`, and `offset` = where the next page starts.
const answer = (results: unknown[], offset = results.length, total = results.length) => json({ results, total, offset, urlTemplate: "https://app.hubspot.com/contacts/1234567/record/0-3/{id}?utm_source=mcp" });
const deal = (id: string, updated: string, extra: Record<string, unknown> = {}) => ({
  id, properties: { dealname: "Acme renewal", pipeline: "default", dealstage: "contractsent", amount: "12000.50", hubspot_owner_id: "77", hs_lastmodifieddate: updated, ...extra },
});
const NOW = Date.parse("2026-11-17T00:00:00Z");
const opts = (extra = {}) => ({ days: 30, deadline: Date.now() + 60_000, now: NOW, ...extra });

it("deals: the first pass is baseline from history_days, later passes from the cursor; ids, owner and amount land", async () => {
  const { store, writes, scopes } = fakeStore();
  let sinceSeen = "";
  let page = [deal("1", "2026-11-10T10:00:00.000Z")];
  const call = async (tool: string, args: Record<string, any>) => {
    expect(tool).toBe("search_crm_objects");
    sinceSeen = args.filterGroups[0].filters[0].value;
    return answer(page);
  };
  await syncObject(store, call, "deals", opts());
  expect(Number(sinceSeen)).toBe(NOW - 30 * 86_400_000);
  expect(writes[0]).toMatchObject({ table: "deal", baseline: true, row: { deal_id: "1", name: "Acme renewal", stage: "contractsent", amount: 12000.5, owner_id: "77", company_ids: [], contact_ids: [], url: "https://app.hubspot.com/contacts/1234567/record/0-3/1" } });
  expect(scopes.get("deals")).toEqual({ baselined: true, cursor: "2026-11-10T10:00:00.000Z" });

  writes.length = 0;
  page = [deal("2", "2026-11-16T07:00:00.000Z")];
  await syncObject(store, call, "deals", opts());
  expect(Number(sinceSeen)).toBe(Date.parse("2026-11-10T10:00:00.000Z"));
  expect(writes[0]).toMatchObject({ row: { deal_id: "2" }, baseline: false });
});

it("deals: a record HubSpot indexes late, older than the newest seen but inside the late-item window, is still written; an old batch is not read again", async () => {
  const { store, writes, scopes } = fakeStore();
  let since = "";
  let page = [deal("1", "2026-11-10T10:00:00.000Z")];
  const call = async (_tool: string, args: Record<string, any>) => (since = args.filterGroups[0].filters[0].value, answer(page));
  const at = (iso: string) => opts({ now: Date.parse(iso) });
  await syncObject(store, call, "deals", at("2026-11-10T10:30:00Z"));
  expect(scopes.get("deals")?.cursor).toBe("2026-11-10T08:30:00.000Z"); // two hours behind now
  page = [deal("1", "2026-11-10T10:00:00.000Z"), deal("2", "2026-11-10T09:00:00.000Z")]; // #2 is listed only now
  writes.length = 0;
  await syncObject(store, call, "deals", at("2026-11-10T11:00:00Z"));
  expect(Number(since)).toBe(Date.parse("2026-11-10T08:30:00.000Z"));
  expect(writes.some((w) => w.row.deal_id === "2")).toBe(true);
  await syncObject(store, call, "deals", at("2026-11-11T11:00:00Z")); // a day later: nothing new, and the cursor stops at the newest record
  expect(scopes.get("deals")?.cursor).toBe("2026-11-10T10:00:00.000Z");
});

it("odd data never fails a pass (a junk amount, no timestamp); a search error leaves the cursor and the type un-baselined", async () => {
  const { store, writes, scopes } = fakeStore();
  const odd = { id: "2", properties: { dealname: "x", amount: "n/a" } };
  await syncObject(store, async () => answer([deal("1", "2026-11-10T00:00:00.000Z"), odd, deal("3", "2026-11-12T00:00:00.000Z")]), "deals", opts());
  expect(writes.map((w) => w.row.deal_id)).toEqual(["1", "2", "3"]);
  expect(writes[1]!.row).toMatchObject({ amount: null, company_ids: [], source_updated_at: null });
  expect(scopes.get("deals")?.cursor).toBe("2026-11-12T00:00:00.000Z");
  const f2 = fakeStore();
  await expect(syncObject(f2.store, async () => ({ isError: true, content: [{ type: "text", text: "no access to deals" }] }), "deals", opts())).rejects.toThrow(/no access/);
  expect(f2.scopes.get("deals")).toEqual({ baselined: false, cursor: expect.any(String) });
});

// A fake HubSpot search over records { id, time }: GTE by time (oldest first, ties by id), or EQ time with id GT, by id.
const searchOver = (data: { id: number; time: string }[], rec: (id: number, time: string) => unknown, log: Record<string, any>[] = []) => async (_: string, args: Record<string, any>) => {
  log.push(args);
  const [mod, idf] = args.filterGroups[0].filters;
  const t = Number(mod.value);
  const hit = mod.operator === "EQ" ? data.filter((d) => Date.parse(d.time) === t && d.id > Number(idf.value)).sort((a, b) => a.id - b.id) : data.filter((d) => Date.parse(d.time) >= t).sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id - b.id);
  return answer(hit.slice(0, args.limit).map((d) => rec(d.id, d.time)), 0, hit.length);
};

it("pages by modified time (the next page starts at the last time seen); a spent budget saves the cursor and resumes", async () => {
  const t = (i: number) => new Date(NOW - 20 * 86_400_000 + i * 60_000).toISOString();
  const data = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, time: t(i) }));
  const { store, writes, scopes } = fakeStore();
  await syncObject(store, searchOver(data, (id, time) => deal(String(id), time)), "deals", opts());
  expect(new Set(writes.map((w) => w.row.deal_id)).size).toBe(450);
  expect(scopes.get("deals")).toEqual({ baselined: true, cursor: t(449) });

  const slow = fakeStore();
  const spent = { pass: {} as any };
  await syncObject(slow.store, searchOver(data, (id, time) => deal(String(id), time)), "deals", opts({ deadline: Date.now() - 1, ...spent }));
  expect(slow.scopes.get("deals")).toEqual({ baselined: false, cursor: t(199) }); // one page read, then the budget was spent
  // The pass stopped early, so it is not comparable, but it still records the page it read against the total it saw.
  expect(spent.pass).toEqual({ total: 450, fetched: 200, finished: false });
});

it("more than a page of records at one modified time (a bulk edit) are read by id, and a spent budget resumes inside them", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const TOTAL = 450;
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const data = Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, time: TIE }));
  const calls: Record<string, any>[] = [];
  const call = searchOver(data.concat([{ id: TOTAL + 1, time: "2026-09-02T00:00:00.000Z" }]), contact, calls);
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  await syncObject(store, call, "contacts", opts());
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(TOTAL + 1);
  expect(scopes.get("contacts")?.cursor).toBe("2026-09-02T00:00:00.000Z");

  // When the bulk edit is the newest time, finishing it moves the cursor past it (no rereading it every pass).
  const newest = fakeStore();
  newest.scopes.set("contacts", { baselined: true, cursor: TIE });
  await syncObject(newest.store, searchOver(data, contact), "contacts", opts());
  expect(newest.scopes.get("contacts")?.cursor).toBe(new Date(Date.parse(TIE) + 1).toISOString());

  // A budget that runs out inside the tie saves "<time>#<id>" for the last confirmed page; the next pass starts one overlap
  // behind that id, so a record published late just below it is read again (the upsert is a no-op) rather than skipped.
  const part = fakeStore();
  part.scopes.set("contacts", { baselined: true, cursor: TIE });
  // The first id page completes and the query above it confirms id 200; the request above it then runs past the deadline, so
  // Id 200 is the last confirmed checkpoint.
  let ties = 0;
  const slowTie = async (tool: string, args: Record<string, any>) => {
    if (args.filterGroups[0].filters[0].operator === "EQ" && ties++ > 1) await new Promise((r) => setTimeout(r, 40));
    return call(tool, args);
  };
  const partPass = { pass: {} as any };
  await syncObject(part.store, slowTie, "contacts", opts({ deadline: Date.now() + 20, ...partPass }));
  // A bulk-edit pass that runs out of time records the counters it measured, unfinished: the whole-scope total it saw and
  // the distinct ids it read.
  expect(partPass.pass).toEqual({ total: 451, fetched: 400, finished: false });
  const first = part.scopes.get("contacts")!.cursor!;
  expect(first).toMatch(/^2026-09-01T04:00:00.000Z#\d+$/);
  const done = Number(first.split("#")[1]);
  expect(done).toBe(200); // the page read before the budget ran out
  calls.length = 0;
  part.writes.length = 0;
  await syncObject(part.store, call, "contacts", opts());
  expect(calls[0]!.filterGroups[0].filters[1]).toMatchObject({ propertyName: "hs_object_id", operator: "GT", value: String(done - 100) });
  expect(Number(part.writes[0]!.row.contact_id)).toBe(done - 99); // one overlap reads back; every id still lands once
});

it("a resumed tie's id checkpoint does not carry into a newer bulk edit with lower ids", async () => {
  const T1 = "2026-09-01T04:00:00.000Z", T2 = "2026-09-01T05:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const data = [{ id: 1000, time: T1 }, ...Array.from({ length: 450 }, (_, i) => ({ id: i + 1, time: T2 }))];
  const calls: Record<string, any>[] = [];
  const call = searchOver(data, contact, calls);
  const { store, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: `${T1}#1000` });
  // A controlled clock: the budget runs out exactly when the third T2 request is answered.
  let clock = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const deadline = clock + 1000;
  let ties = 0;
  const slow = async (tool: string, args: Record<string, any>) => {
    if (args.filterGroups[0].filters[0].operator === "EQ" && Number(args.filterGroups[0].filters[0].value) === Date.parse(T2) && ties++ > 0) clock = deadline;
    return call(tool, args);
  };
  try {
    await syncObject(store, slow, "contacts", opts({ deadline }));
  } finally {
    now.mockRestore();
  }
  const [time, id] = scopes.get("contacts")!.cursor!.split("#");
  expect(time).toBe(T2);
  expect(Number(id)).toBeLessThan(1000); // T1's id 1000 would make the next pass skip T2's ids above it
  calls.length = 0;
  await syncObject(store, call, "contacts", opts());
  expect(scopes.get("contacts")?.cursor).toBe(new Date(Date.parse(T2) + 1).toISOString()); // T2 read whole
});

it("activities: one table keyed by type and id, body capped, the setting selects types and rejects unknown words", async () => {
  const { store, writes } = fakeStore();
  const note = { id: "9", properties: { hs_timestamp: "1794000000000", hs_note_body: "x".repeat(5000), hubspot_owner_id: "77", hs_lastmodifieddate: "2026-11-16T00:00:00.000Z" } };
  await syncObject(store, async () => answer([note]), "notes", opts());
  expect(writes[0]).toMatchObject({ table: "activity", row: { activity_id: "notes:9", type: "note", body_truncated: true, contact_ids: [], deal_ids: [], company_ids: [], owner_id: "77", occurred_at: new Date(1794000000000).toISOString() } });
  expect(writes[0]!.row.body.length).toBeLessThanOrEqual(4096);
  expect(selected(["deals", "activities"])).toEqual(["deals", "emails", "calls", "meetings", "notes", "tasks"]);
  expect(() => selected(["deals", "tickets"])).toThrow(/unknown tickets/);
});

it("owners: every page of search_owners, active or not, by owner id, checkpointed a page at a time with the email of those that have a user", async () => {
  const pages: Record<string, unknown> = {
    "": { owners: [{ ownerId: 11, name: "Ada Lovelace", isActive: false }, { ownerId: 12, name: " ", isActive: true }], hasMore: true, offset: 20 },
    "20": { owners: [{ ownerId: 20, name: "Grace Hopper", isActive: true }], hasMore: false, offset: 21 },
    "12": { owners: [{ ownerId: 12, name: " ", isActive: true }], hasMore: true, offset: 20 },
  };
  const seen: unknown[] = [];
  const call = async (tool: string, args: Record<string, any>) =>
    tool === "search_crm_objects"
      ? (expect(args.objectType).toBe("users"), json({ results: [{ id: 900, properties: { hs_email: "Grace@Example.com", hubspot_owner_id: "20" } }, { id: 901, properties: { hubspot_owner_id: "12" } }], total: 2, offset: 2 }))
      : (expect(tool).toBe("search_owners"), seen.push(args.offset), json(pages[String(args.offset ?? "")]));
  expect(await ownersPage(call)).toEqual({ owners: [{ id: "11", name: "Ada Lovelace" }, { id: "12", name: null }], next: 20 });
  expect(await ownersPage(call, 20)).toEqual({ owners: [{ id: "20", name: "Grace Hopper" }] });
  seen.length = 0;

  const { store, writes } = fakeStore();
  const spent = fakeStore();
  await syncReference(spent.store, call, ["contacts"], Date.now() - 1); // a spent budget stops the writes too: nothing is written
  expect(spent.writes).toEqual([]);
  expect((await spent.store.scope("owners")).cursor).toBe("11"); // and the next pass starts at the first owner not written
  let clock = 1000; // a controlled clock: each write takes 20 ms
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const slowStore = { ...store, upsert: async (...a: Parameters<typeof store.upsert>) => ((clock += 20), store.upsert(...a)) } as unknown as SourceStore;
  await syncReference(slowStore, call, ["contacts"], 1030); // the budget runs out after page one: its offset is kept
  now.mockRestore();
  expect(writes.map((w) => w.row.user_id)).toEqual(["11", "12"]);
  expect((await store.scope("owners")).cursor).toBe("20");
  // ...and one that runs out inside a page keeps the id of the first owner not written, which is where the next pass starts.
  const mid = fakeStore();
  clock = 1000;
  const now2 = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const slowMid = { ...mid.store, upsert: async (...a: Parameters<typeof store.upsert>) => ((clock += 20), mid.store.upsert(...a)) } as unknown as SourceStore;
  await syncReference(slowMid, call, ["contacts"], 1010);
  now2.mockRestore();
  expect(mid.writes.map((w) => w.row.user_id)).toEqual(["11"]);
  expect((await mid.store.scope("owners")).cursor).toBe("12");
  seen.length = 0;
  mid.writes.length = 0;
  await syncReference(mid.store, call, ["contacts"]); // resumes at 12 (not page one), writes the rest, clears the cursor
  expect(seen).toEqual([12, 20]);
  expect(mid.writes.map((w) => w.row.user_id)).toEqual(["12", "20"]);
  expect((await mid.store.scope("owners")).cursor).toBe("");
  writes.length = 0;
  seen.length = 0;
  await syncReference(store, call, ["contacts"]); // the next pass resumes there and, reaching the end, clears it
  expect(seen).toEqual([20]);
  expect((await store.scope("owners")).cursor).toBe("");
  writes.length = 0;
  await syncReference(store, call, ["contacts"]);
  expect(writes.map((w) => [w.table, w.row.user_id, w.row.display_name, w.row.email])).toEqual([["users", "11", "Ada Lovelace", null], ["users", "12", null, null], ["users", "20", "Grace Hopper", "grace@example.com"]]);
});

it("a users scan that repeats a page, or misses the deadline, fails instead of blanking the stored emails", async () => {
  const owners = { owners: [{ ownerId: 11, name: "Ada Lovelace" }], hasMore: false, offset: 12 };
  const users = (offset: number) =>
    offset === 0
      ? json({ results: [{ id: 1, properties: { hs_email: "ada@example.com", hubspot_owner_id: "11" } }, { id: 2, properties: { hs_email: "x@example.com", hubspot_owner_id: "12" } }], total: 3, offset: 2 })
      : json({ results: [{ id: 2, properties: { hs_email: "x@example.com", hubspot_owner_id: "12" } }], total: 3, offset: 3 }); // id 2 repeated, id 3 never read
  const dup = async (tool: string, args: Record<string, any>) => (tool === "search_owners" ? json(owners) : users(Number(args.offset ?? 0)));
  const { store, writes } = fakeStore();
  await expect(syncReference(store, dup, ["contacts"])).rejects.toThrow(/incomplete users answer: 2 distinct users of 3/);
  // Owners still sync without the email field: the stored emails are left as they are, not nulled.
  expect(writes.map((w) => [w.row.user_id, "email" in w.row])).toEqual([["11", false]]);

  const slow = async (tool: string) => (tool === "search_owners" ? json(owners) : new Promise<never>(() => undefined)); // a users page that never answers
  await expect(syncReference(fakeStore().store, slow, ["contacts"], Date.now() + 60)).rejects.toThrow(/did not answer within the reference budget/);
});

it("a search that ran from its start to its end reports HubSpot's total against the distinct records read; a resumed one records the newer window it ended on with finished false", async () => {
  const mk = (total: number, ids: string[]) => async () => answer(ids.map((id) => deal(id, "2026-11-10T10:00:00.000Z")), ids.length, total);
  const whole = { pass: {} as any };
  await syncObject(fakeStore().store, mk(2, ["1", "2"]), "deals", opts(whole));
  expect(whole.pass).toMatchObject({ total: 2, fetched: 2, finished: true });
  // A pass resumed inside a bulk-edit time never read the scope from its start: it records the newer window's numbers, unfinished.
  const f = fakeStore();
  await f.store.saveScope("deals", "2026-11-10T10:00:00.000Z#7", false);
  const resumed = { pass: {} as any };
  await syncObject(f.store, async (tool, args: any) => answer([deal("8", "2026-11-10T10:00:00.000Z")], 1, 1), "deals", opts(resumed));
  expect(resumed.pass).toEqual({ total: 1, fetched: 1, finished: false });
});

// These two drive real retries (which sleep between attempts), so the clock and timers are faked around them.
const withRetries = async (run: () => Promise<unknown>) => {
  vi.useFakeTimers({ now: NOW });
  try {
    // Bun's fake timers have no async advance: let the retry's awaits settle, then step the clock a second at a time.
    const p = run();
    let settled = false;
    p.then(() => (settled = true), () => (settled = true));
    for (let i = 0; i < 30 && !settled; i++) {
      await new Promise<void>((r) => setImmediate(r));
      vi.advanceTimersByTime(1_000);
    }
    await p;
  } finally {
    vi.useRealTimers();
  }
};

it("a short page below HubSpot's total keeps the contacts cursor at the pass start and records the shortfall", async () => {
  const T = new Date(NOW - 60_000).toISOString();
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const full = Array.from({ length: 200 }, (_, i) => contact(i + 1, T));
  let calls = 0;
  const call = async () => (calls++ === 0 ? answer(full, full.length, 4950) : answer([], 0, 4950));
  const { store, scopes } = fakeStore();
  const pass = {} as any;
  await withRetries(() => syncObject(store, call, "contacts", opts({ pass })));
  expect(calls).toBe(4); // the full page, then the same time re-issued three times in all before giving up
  expect(pass).toEqual({ total: 4950, fetched: 200, finished: true }); // the shortfall stays visible to the detector
  // The pass began 30 days back; the cursor did not move past it, so the next pass re-reads the same window. A short first
  // pass is not a finished baseline either.
  expect(scopes.get("contacts")).toEqual({ baselined: false, cursor: new Date(NOW - 30 * 86_400_000).toISOString() });
});

it("a resumed bulk-edit read that ends short keeps its own id checkpoint, reports that page's shortfall and records one gap", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const { store, scopes, gaps, order, passes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: `${TIE}#100` });
  const boundaries: string[] = [];
  let calls = 0;
  const shortTie = async (_: string, args: Record<string, any>) => {
    calls++;
    const [mod, idf] = args.filterGroups[0].filters;
    expect(mod).toMatchObject({ propertyName: "lastmodifieddate", operator: "EQ", value: String(Date.parse(TIE)) });
    boundaries.push(idf.value); // every attempt starts at the same boundary, one overlap behind the saved id
    return answer([contact(101, TIE)], 1, 2); // 2 matches reported, only id 101 served
  };
  const pass = {} as any;
  await withRetries(() => syncKind(store, shortTie, "contacts", opts({ pass })));
  expect(calls).toBe(3);
  expect(boundaries).toEqual(["0", "0", "0"]); // 100 - the overlap, floored at 0
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: `${TIE}#100` }); // not past the unread time
  expect(passes).toEqual([{ total: 2, fetched: 1, finished: false }]); // the shortfall is visible on a resumed pass too, unfinished
  // The retries are exhausted on a tie the counts proved: one gap marker under the pass's scope, with the tie's time and the
  // counts in detail, not an error and not a finished pass.
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({ source: "hubspot", scope: "contacts" });
  expect(gaps[0]!.why).toContain(`the bulk-edit tie at ${TIE}`);
  expect(gaps[0]!.why).toContain("1 of 2");
  expect(order).toEqual(["run", "gap"]); // after the pass row, so the pass that proved the gap cannot clear it
});

it("a resumed bulk-edit pass that spends its budget still records the tie range it read, unfinished", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => contact(from + i, TIE));
  // The pass starts inside the tie, reads a full id page (201-400 of 600), and the budget runs out before the next
  // query answers: it measured 400 of 600 in this range and must record that with finished false.
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return answer([], 0, 0);
    if (Number(idf.value) === 100) return answer(range(201, 400), 200, 600);
    await new Promise((r) => setTimeout(r, 40)); // answered after the pass budget: the clock decides, not the machine
    return answer([], 0, 0);
  };
  const { store, scopes, gaps, passes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: `${TIE}#200` });
  vi.useFakeTimers({ now: NOW });
  try {
    const p = syncKind(store, call, "contacts", opts({ deadline: NOW + 20 }));
    let settled = false;
    p.then(() => (settled = true), () => (settled = true));
    for (let i = 0; i < 20 && !settled; i++) {
      await new Promise<void>((r) => setImmediate(r));
      vi.advanceTimersByTime(5);
    }
    await p;
  } finally {
    vi.useRealTimers();
  }
  expect(passes).toEqual([{ total: 600, fetched: 200, finished: false }]);
  expect(gaps).toEqual([]); // a budget stop in the middle of a tie is not a proved gap
});

it("an activity tie gap records under the pass's own scope, so the feed's next normal pass clears it", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const email = (id: number, time: string) => ({ id, properties: { hs_email_subject: `s${id}`, hs_email_text: "body", hs_timestamp: String(NOW), hs_lastmodifieddate: time } });
  const { store, scopes, gaps, order, passes } = fakeStore();
  scopes.set("activity:emails", { baselined: true, cursor: `${TIE}#100` });
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod] = args.filterGroups[0].filters;
    expect(mod).toMatchObject({ propertyName: "hs_lastmodifieddate", operator: "EQ", value: String(Date.parse(TIE)) });
    return answer([email(101, TIE)], 1, 2); // 2 matches reported, only id 101 served: retries out
  };
  const pass = {} as any;
  await withRetries(() => syncKind(store, call, "emails", opts({ pass })));
  expect(passes).toEqual([{ total: 2, fetched: 1, finished: false }]);
  expect(scopes.get("activity:emails")).toEqual({ baselined: true, cursor: `${TIE}#100` }); // the gap holds the cursor
  // scopeIssues keys scopes by the ingest_run's own scope, which `emails` is; "activity:emails" would be a name no pass has.
  expect(gaps).toEqual([{ source: "hubspot", scope: "emails", why: expect.stringContaining(`the bulk-edit tie at ${TIE}`) }]);
  expect(order).toEqual(["run", "gap"]); // under the pass row's scope, after that row

  gaps.length = 0;
  order.length = 0;
  await syncKind(store, async () => answer([], 0, 0), "emails", opts()); // a normal pass reads the tie whole
  expect(gaps).toEqual([]); // and records no second gap row: its pass row is the recovery
  expect(order).toEqual(["run"]); // the normal pass writes its row and no gap marker, which clears the gap on read
});

it("a resumed bulk-edit pass whose writes spend the budget records the range it read, unfinished", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const page = Array.from({ length: 200 }, (_, i) => contact(201 + i, TIE));
  const { store, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: `${TIE}#200` });
  let left = page.length;
  // Writing the last row of the page takes the rest of the budget: no further query is made, so the timeout handler never runs
  // and the pass must still report the range it read (201-400 of the 600 the id query counted).
  const slowWrites = {
    ...store,
    upsert: async (...args: Parameters<typeof store.upsert>) => {
      if (--left === 0) vi.advanceTimersByTime(60_000); // the last write outlasts the pass budget
      return store.upsert(...args);
    },
  } as typeof store;
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return answer([], 0, 0);
    return Number(idf.value) === 100 ? answer(page, 200, 600) : answer([], 0, 0);
  };
  const pass = {} as any;
  vi.useFakeTimers({ now: NOW });
  try {
    await syncObject(slowWrites, call, "contacts", { ...opts({ pass }), deadline: NOW + 40 });
  } finally {
    vi.useRealTimers();
  }
  expect(pass).toEqual({ total: 600, fetched: 200, finished: false });
  // The page's id was never confirmed, so id 200 stays the checkpoint: the next pass resumes inside the tie instead of its start.
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: `${TIE}#200` });
});

it("a fresh pass whose later retry the budget refuses records the whole scope it measured, not the later window", async () => {
  const T = new Date(NOW - 60_000).toISOString();
  const contact = (id: number) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: T } });
  const first = Array.from({ length: 200 }, (_, i) => contact(i + 1));
  const later = Array.from({ length: 50 }, (_, i) => contact(201 + i));
  let calls = 0;
  // The first query counts 600 for the scope and serves a full page; the next counts 401 but serves 50, and the retry needs a
  // 2 s wait the 1 s budget refuses. The pass measured 250 of 600 for the scope, not 50 of 401 for the later window.
  const call = async () => (calls++ === 0 ? answer(first, first.length, 600) : answer(later, later.length, 401));
  const { store } = fakeStore();
  const pass = {} as any;
  vi.useFakeTimers({ now: NOW });
  try {
    await syncObject(store, call, "contacts", opts({ pass, deadline: NOW + 1000 }));
  } finally {
    vi.useRealTimers();
  }
  expect(pass).toEqual({ total: 600, fetched: 250, finished: false });
});

it("a resumed tie that ends on a short page reports the whole range it read, not just that page", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => contact(from + i, TIE));
  // The pass resumes at id 100, reads a full page (101-300 of 600), then a short page of 50 whose retry the budget refuses. It
  // measured 250 distinct ids of the 600 the range's first query counted; the row must not record only the last page's 400/50.
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return answer([], 0, 0);
    const after = Number(idf.value);
    if (after === 0) return answer(range(101, 300), 200, 600);
    return answer(range(301, 350), 50, 400);
  };
  const { store, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: `${TIE}#100` });
  const pass = {} as any;
  vi.useFakeTimers({ now: NOW });
  try {
    await syncObject(store, call, "contacts", opts({ pass, deadline: NOW + 1000 }));
  } finally {
    vi.useRealTimers();
  }
  expect(pass).toEqual({ total: 600, fetched: 250, finished: false });
});

it("a short page whose retry the budget refuses leaves the pass unfinished, with its counters recorded", async () => {
  const T = new Date(NOW - 60_000).toISOString();
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const page = Array.from({ length: 50 }, (_, i) => contact(i + 1, T));
  const { store } = fakeStore();
  const pass = {} as any;
  // The retry needs a 2 s wait; a 1 s budget refuses it, so the pass stopped early rather than reaching the search's end.
  await syncObject(store, async () => answer(page, page.length, 100), "contacts", opts({ pass, deadline: Date.now() + 1000 }));
  expect(pass.fetched).toBe(50);
  expect(pass).toEqual({ total: 100, fetched: 50, finished: false });
});

it("a short tie whose first id page gives up keeps the pass start: the id switch is not a read boundary", async () => {
  const T = new Date(NOW - 60_000).toISOString();
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const all = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, time: T }));
  const calls: Record<string, any>[] = [];
  // The GTE page fills (200 of the 450 matched), so the search switches to id paging at "0"; every id page (GT 0) then serves
  // 100 of the 250 left (shorter than the limit, its own total says 250): no id page completes, so no id-ordered page is a safe boundary.
  const call = async (_: string, args: Record<string, any>) => {
    calls.push(args);
    const [mod, idf] = args.filterGroups[0].filters;
    const eq = mod.operator === "EQ";
    const after = eq ? Number(idf.value) : -1;
    const hit = all.filter((d) => d.id > after).sort((a, b) => a.id - b.id);
    const served = eq ? Math.min(100, hit.length) : hit.slice(0, args.limit).length;
    return answer(hit.slice(0, served).map((d) => contact(d.id, d.time)), args.limit, 450);
  };
  const { store, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: T });
  const pass = {} as any;
  await withRetries(() => syncObject(store, call, "contacts", opts({ pass })));
  expect(pass.finished).toBe(true); // it reached the end of its search, short of HubSpot's total
  expect(pass.fetched).toBeLessThan(pass.total); // the shortfall stays visible to the detector
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: T }); // not `${T}#0`: no id page completed, so rows at that time may be unindexed
});

it("a short page that fills out on retry is read whole in the same pass", async () => {
  const T = new Date(NOW - 60_000).toISOString();
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const first = Array.from({ length: 100 }, (_, i) => contact(i + 1, T));
  const all = Array.from({ length: 150 }, (_, i) => contact(i + 1, T));
  let calls = 0;
  // The same GTE query: the first answer omits the last 50 (index lag), the retry has the whole set.
  const call = async () => (calls++ === 0 ? answer(first, first.length, 150) : answer(all, all.length, 150));
  const { store, writes, scopes } = fakeStore();
  const pass = {} as any;
  await withRetries(() => syncObject(store, call, "contacts", opts({ pass })));
  expect(calls).toBe(2);
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(150);
  expect(pass).toMatchObject({ total: 150, fetched: 150, finished: true });
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: new Date(NOW - 2 * 3_600_000).toISOString() }); // caught up, with the late-item window
});

it("a bulk-edit tie larger than one page keeps the ids it read when a pass gives up, and later pages become visible over several passes and complete", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const TOTAL = 450;
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  // Every record is at TIE, so every query after the time is one id-ordered tie. HubSpot's index publishes the bulk edit over
  // passes: `visible` ids now, the rest cases: GTE by time, or EQ time above the id boundary (`total` counts the ids it has not served yet).
  let visible = 200;
  const all = Array.from({ length: TOTAL }, (_, i) => i + 1);
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    const eq = mod.operator === "EQ";
    const after = eq ? Number(idf.value) : -1;
    const total = eq ? TOTAL - after : Date.parse(TIE) >= Number(mod.value) ? TOTAL : 0;
    const hit = all.filter((id) => id > after && (eq || Date.parse(TIE) >= Number(mod.value)) && id <= visible).sort((a, b) => a - b);
    return answer(hit.slice(0, args.limit).map((id) => contact(id, TIE)), args.limit, total);
  };
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  const seenIds = new Set<string>();
  const collect = () => writes.forEach((w) => seenIds.add(w.row.contact_id as string));
  const pass = {} as any;
  await withRetries(() => syncObject(store, call, "contacts", opts({ pass })));
  collect();
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(200);
  expect(pass.finished).toBe(true); // it ended its search, short of HubSpot's total
  expect(pass.fetched).toBeLessThan(pass.total); // the shortfall stays visible to the detector
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: `${TIE}#200` }); // not the pass start: the ids read are kept

  visible = 400; // the next page of the tie becomes visible
  writes.length = 0;
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  collect();
  // The pass starts 100 behind the checkpoint (the overlap: a late id just below it is re-read, its upsert a no-op) and
  // reads a full page on from there; the checkpoint must advance inside the tie, not fall back to its start.
  const second = new Set(writes.map((w) => w.row.contact_id));
  expect(second.has("101")).toBe(true);
  expect(second.has("300")).toBe(true);
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: `${TIE}#300` }); // advances inside the tie, not back to TIE

  visible = TOTAL; // the rest lands
  writes.length = 0;
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  collect();
  // The remaining ids plus the overlap read; the tie is read whole and the cursor moves past it.
  expect(new Set(writes.map((w) => w.row.contact_id))).toContain("450");
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: new Date(Date.parse(TIE) + 1).toISOString() }); // read whole, past the tie

  // Every one of the 450 ids reached the writer across the three passes (the overlap re-reads are upserts, not skips).
  expect(new Set(seenIds)).toEqual(new Set(all.map(String)));
});

it("a full id page that begins above ids the index has not published is no checkpoint: the tie re-reads from its first id and the hidden ids land", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const TOTAL = 450;
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  // The index counts all 450 ids at TIE from the first query, but publishes ids 1-200 only after the first pass. The first
  // id page served is 201-400 — full and equal to what it started from — but the query above id 400 reports 50 ids it did
  // not serve below that boundary, so id 400 is no checkpoint. Saving it would make every later pass query only ids above 400.
  let lower = false; // ids 1-200 published
  const all = Array.from({ length: TOTAL }, (_, i) => i + 1);
  const visible = () => (lower ? all : all.filter((id) => id >= 201));
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    const eq = mod.operator === "EQ";
    const after = eq ? Number(idf.value) : -1;
    const at = Date.parse(TIE) >= Number(mod.value);
    const total = at ? TOTAL - (eq ? after : 0) : 0; // counts the ids it has not served yet, hidden ones included
    const hit = visible().filter((id) => id > after && at).sort((a, b) => a - b);
    return answer(hit.slice(0, args.limit).map((id) => contact(id, TIE)), args.limit, total);
  };
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  const pass = {} as any;
  await withRetries(() => syncObject(store, call, "contacts", opts({ pass })));
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(250); // the published ids 201-450 land
  expect(pass.finished).toBe(true); // it ended its search, short of HubSpot's total
  expect(pass.fetched).toBeLessThan(pass.total); // the shortfall stays visible to the detector
  // The counts (450 above the tie's start, 50 above id 400) prove rows below 400 were counted but not served: the cursor
  // holds the tie's own time, not the tie's id key, so the ids below 400 are reachable on the next pass.
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: TIE });

  lower = true; // ids 1-200 are published; a read from the tie's first id reaches every id
  writes.length = 0;
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  const ids = new Set(writes.map((w) => w.row.contact_id));
  expect(ids.has("1")).toBe(true);
  expect(ids.has("200")).toBe(true); // the ids the full page had skipped are written
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: new Date(Date.parse(TIE) + 1).toISOString() }); // read whole, past the tie
});

it("a budget spent straight after a full id page, before the query above it confirms it, does not save that page's id", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => contact(from + i, TIE));
  // The first id answer counts 500 above the tie's start but serves 201-400 (full). The query above 400 is the one that would
  // prove whether 1-200 were published; the budget runs out before it answers. The page's ids are written, but id 400 is
  // unconfirmed, so the cursor must not save the tie's id key: it stays at the tie's own time and the next pass reads from its first id.
  let idCalls = 0;
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return Number(mod.value) <= Date.parse(TIE) ? answer(range(201, 400), 200, 500) : answer([], 0, 0);
    const after = Number(idf.value);
    if (after === 0) return answer(range(201, 400), 200, 500);
    if (idCalls++ === 0) {
      await new Promise((r) => setTimeout(r, 40)); // the confirming query runs past the budget
      return answer([], 0, 0);
    }
    return answer([], 0, 0);
  };
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  await syncObject(store, call, "contacts", opts({ deadline: Date.now() + 20 }));
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(200); // 201-400 were served and written
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: TIE }); // not the tie's id key: the boundary was never confirmed
});

it("a gap proven at a boundary keeps the tie's time instead of advancing past the tie", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => contact(from + i, TIE));
  // The time window agrees with itself (200 served, total 200), so the whole-pass check is not what holds the cursor. Id paging
  // then over-reports once: the first id answer is short (50 of a claimed 1000) and its retry serves a full page (801-1000,
  // total 200, read whole). The query above 1000 counts 0, and 1000 - 0 > 200 shows ~800 ids below the boundary were counted
  // but never served: a gap below the ids read. `tieRead` (200) now reaches `tieTotal` (200), so the old code cleared the gap,
  // marked the tie whole and moved the cursor to TIE+1ms — past the ~800 unread ids. The cursor must stay at the tie's time.
  let idCalls = 0;
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return Number(mod.value) <= Date.parse(TIE) ? answer(range(801, 1000), 200, 200) : answer([], 0, 0);
    const after = Number(idf.value);
    if (after === 0) return idCalls++ === 0 ? answer(range(951, 1000), 50, 1000) : answer(range(801, 1000), 200, 200);
    if (after === 1000) return answer([], 0, 0); // 1000 - 0 > 200 proves the gap; the tie ends here
    throw new Error(`unexpected id query above ${after}`);
  };
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  expect(new Set(writes.map((w) => w.row.contact_id)).size).toBe(200); // 801-1000 were served and written
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: TIE }); // not TIE+1ms: ids below 801 were counted, not read
});

it("an id published below a checkpoint, inside the resume overlap, is re-read by the next pass instead of skipped", async () => {
  const TIE = "2026-09-01T04:00:00.000Z";
  const contact = (id: number, time: string) => ({ id, properties: { email: `c${id}@example.com`, lastmodifieddate: time } });
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => contact(from + i, TIE));
  // Pass 1 reads two full id pages (1-200, then 201-400) and gives up on the third, so id 400 is a confirmed checkpoint. Id 350
  // is published only afterwards, below that checkpoint but within the resume overlap (100 ids): the next pass starts at
  // GT 300 and reads it again instead of skipping it.
  let pass = 1;
  const call = async (_tool: string, args: Record<string, any>) => {
    const [mod, idf] = args.filterGroups[0].filters;
    if (mod.operator === "GTE") return Number(mod.value) <= Date.parse(TIE) ? answer(ids(1, 200), 200, 450) : answer([], 0, 0); // 1-200 at the tie; nothing after it
    const after = Number(idf.value);
    if (pass === 1) {
      if (after === 0) return answer(ids(1, 200), 200, 450); // the switch into id paging, 1-200 again
      if (after === 200) return answer(ids(201, 400), 200, 250); // a full page above 200
      if (after === 400) return answer([], 0, 50); // 401-450 not published: short, retried, given up
    } else if (after === 300) {
      return answer(ids(301, 450), 150, 150); // the overlap reads back from 301, id 350 now present, and the tie completes
    }
    throw new Error(`unexpected query above ${after} in pass ${pass}`);
  };
  const { store, writes, scopes } = fakeStore();
  scopes.set("contacts", { baselined: true, cursor: TIE });
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  expect(scopes.get("contacts")).toEqual({ baselined: true, cursor: `${TIE}#400` }); // two confirmed pages advanced the checkpoint

  pass = 2;
  writes.length = 0;
  await withRetries(() => syncObject(store, call, "contacts", opts()));
  const written = new Set(writes.map((w) => w.row.contact_id));
  expect(written.has("350")).toBe(true); // the late id below the checkpoint was read again
  expect(written.has("450")).toBe(true); // and the pass advanced to the tie's end
});

it("deals: pipelines and their stages land with names, win probability and closed/won flags (won = closed at probability 1)", async () => {
  const { store, writes } = fakeStore();
  const stage = (id: string, label: string, displayOrder: number, probability: string, extra = {}) => ({ id, label, displayOrder, metadata: { probability, ...extra } });
  const call = async (tool: string, args: Record<string, any>) => {
    if (tool === "search_owners") return json({ owners: [] });
    if (tool === "search_crm_objects") return json({ results: [], total: 0 });
    expect(tool).toBe("discover_hubspot_schema");
    expect(args).toEqual({ query: { _queryType: "GET_PIPELINES", objectType: "DEAL" } });
    return json({ pipelineResults: { objectType: "DEAL", results: [
      { id: "3557429463", label: "Sales Pipeline", displayOrder: 0, stages: [stage("a", "Processing", 2, "0.7"), stage("b", "Signed - Integration", 3, "0.9"), stage("c", "Booking Revenue", 4, "1.0"), stage("d", "Closed Lost", 5, "0.0")] },
      { id: "p2", label: "Other", displayOrder: 1, stages: [stage("e", "Closed won", 1, "1.0", { isClosed: "true" }), stage("f", "Won, still open", 0, "1.0", { isClosed: "false" })] },
    ] } });
  };
  await syncReference(store, call, ["deals"]);
  expect(writes.filter((w) => w.table === "pipeline").map((w) => w.row)).toEqual([
    { pipeline_id: "3557429463", label: "Sales Pipeline", display_order: 0 },
    { pipeline_id: "p2", label: "Other", display_order: 1 },
  ]);
  const flags = Object.fromEntries(writes.filter((w) => w.table === "deal_stage").map((w) => [w.row.stage_id, [w.row.pipeline, w.row.is_closed, w.row.is_won]]));
  expect(flags).toEqual({ a: ["3557429463", false, false], b: ["3557429463", false, false], c: ["3557429463", true, true], d: ["3557429463", true, false], e: ["p2", true, true], f: ["p2", false, false] });
});

it("the deals view names the pipeline and deals_won keeps only won stages", () => {
  expect(DDL).toMatch(/p\.label AS pipeline_label/);
  expect(DDL).toMatch(/VIEW src_hubspot\.deals_won AS[\s\S]*?WHERE s\.is_won;/);
});

it("a pipelines answer without a results array fails the reference pass instead of recording nothing", async () => {
  const { store } = fakeStore();
  const call = async (tool: string) => (tool === "search_owners" ? json({ owners: [] }) : tool === "search_crm_objects" ? json({ results: [], total: 0 }) : json({ pipelineResults: {} }));
  await expect(syncReference(store, call, ["deals"])).rejects.toThrow(/GET_PIPELINES/);
});
