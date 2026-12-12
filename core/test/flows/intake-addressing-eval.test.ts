import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWERED_WITHIN, build, decidedOf, influential, interval, itemRow, metrics, modelCovers, outcomeOf, predsOf, WINDOW_FROM, type Item, type Mode, type Pred, type Row } from "../../evals/intake-addressing.ts";

// The Intake addressing eval's scoring on an invented store: no fixture text from the private store is used here.

const OWNER = "UOWN";
const dir = mkdtempSync(join(tmpdir(), "intake-addressing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const at = (day: string, minutes = 0) => Date.parse(`${day}T10:00:00Z`) / 1000 + minutes * 60;
const ts = (n: number) => n.toFixed(6);
const msg = (channel: string, type: string, t: number, user: string, o: { thread?: number; text?: string } = {}) => JSON.stringify({ channel, type, ts: ts(t), thread: o.thread === undefined ? null : ts(o.thread), user, bot: null, subtype: null, text: o.text ?? `invented ${String(t)}`, members: null });
const task = (number: number, o: { labels?: string[]; created: number; closed: number | null; markers: string[] }) => JSON.stringify({ number, status: o.closed ? "done" : "open", labels: o.labels ?? ["needs-response"], created: o.created, closed: o.closed, markers: o.markers });

const root = at("2026-11-20");
const D = at("2026-11-21");
const items = (): Map<string, Item> => new Map(build(dir, OWNER, new Set()).map((i) => [i.id, i]));

beforeAll(() => {
  writeFileSync(
    join(dir, "raw.ndjson"),
    [
      // C1: a thread root, answered by the owner within the window; a later reply after the owner's slow answer.
      msg("C1", "public", root, "U1", { text: `<@${OWNER}> please look` }),
      msg("C1", "public", root + 600, OWNER, { thread: root }),
      msg("C1", "public", at("2026-11-22"), "U1", { text: `<@${OWNER}> and this` }),
      msg("C1", "public", at("2026-11-22", 31), OWNER, { thread: at("2026-11-22") }),
      // C2: a thread with a task open from its root until a close; a reply while it is open, and one after.
      msg("C2", "public", D, "U2", { text: "the ask" }),
      msg("C2", "public", D + 3600, "U2", { thread: D, text: "any news" }),
      msg("C2", "public", D + 7200 * 10, "U2", { thread: D, text: "still there" }),
      // C3: before the window: never an item.
      msg("C3", "public", WINDOW_FROM - 3600, "U3", { text: `<@${OWNER}> old` }),
      // D1: a DM; its first message filed a waiting task; a later top-level message arrives while it is open.
      msg("D1", "im", at("2026-11-23"), "U4", { text: "i will send it" }),
      msg("D1", "im", at("2026-11-23", 120), "U4", { text: "second note" }),
      // C4 has three people writing, C5 seven: unaddressed messages there are gated only where the channel is wide.
      ...["U5", "U6", "U7"].map((u, n) => msg("C4", "private", at("2026-11-24", n), u, { text: "quiet" })),
      ...["U5", "U6", "U7", "U8", "U9", "U10", "U11"].map((u, n) => msg("C5", "public", at("2026-11-24", n), u, { text: "quiet" })),
      // D2: a DM task filed from U4's message covers U4's later top-level message, not U9's.
      msg("D2", "im", at("2026-11-25"), "U4", { text: "ask one" }),
      msg("D2", "im", at("2026-11-25", 60), "U9", { text: "other sender" }),
      msg("D2", "im", at("2026-11-25", 120), "U4", { text: "ask two" }),
      // D3: the owner writing in an unrelated thread of the DM does not answer a top-level ask; a top-level reply does.
      msg("D3", "im", at("2026-11-26", -60), "U4", { text: "an older thread" }),
      msg("D3", "im", at("2026-11-26"), "U4", { text: "ask three" }),
      msg("D3", "im", at("2026-11-26", 5), OWNER, { thread: at("2026-11-26", -60) }),
      msg("D3", "im", at("2026-11-26", 120), "U4", { text: "ask four" }),
      msg("D3", "im", at("2026-11-26", 125), OWNER, { text: "on it" }),
      // C6: wide too, with the owner's own pin on its first message: cover that no gate can take away.
      ...["U5", "U6", "U7", "U8", "U9", "U10", "U11"].map((u, n) => msg("C6", "public", at("2026-11-27", n), u, { text: "quiet" })),
      msg("C6", "public", at("2026-11-27", 90), "U6", { thread: at("2026-11-27"), text: "reply" }),
      ...["U5", "U6", "U7", "U8", "U9", "U10", "U11"].map((u, n) => msg("C7", "public", at("2026-11-28", n), u, { text: "quiet" })),
      msg("C7", "public", at("2026-11-28", 90), "U6", { thread: at("2026-11-28"), text: "reply" }),
      // C5's wide channel: a task filed from its gated first message is no cover once the gate would have refused it.
      msg("C5", "public", at("2026-11-24", 90), "U6", { thread: at("2026-11-24"), text: "reply" }),
      // D4: the owner's own promise, filed as a todo; and the owner's later chatter there, filed as nothing.
      msg("D4", "im", at("2026-11-29"), "U4", { text: "can you send it" }),
      msg("D4", "im", at("2026-11-29", 5), OWNER, { text: "will send it tomorrow" }),
      msg("D4", "im", at("2026-11-29", 60), OWNER, { text: "nice weather" }),
    ]
      .concat([
        task(1, { created: D + 60, closed: D + 7200, markers: [`source:slack:C2:${ts(D)}`] }),
        task(2, { labels: ["waiting-on"], created: at("2026-11-23", 5), closed: null, markers: [`source:slack:D1:${ts(at("2026-11-23"))}`, "source:gmail:thread-x"] }),
        task(3, { created: at("2026-11-25", 5), closed: null, markers: [`source:slack:D2:${ts(at("2026-11-25"))}`] }),
        task(5, { created: at("2026-11-27", 30), closed: null, markers: [`source:slack:pin:C6:${ts(at("2026-11-27"))}`] }),
        task(6, { labels: ["waiting-on"], created: at("2026-11-28", 30), closed: null, markers: [`source:slack:C7:${ts(at("2026-11-28"))}`] }),
        task(4, { created: at("2026-11-24", 30), closed: null, markers: [`source:slack:C5:${ts(at("2026-11-24"))}`] }),
        task(7, { labels: ["todo"], created: at("2026-11-29", 6), closed: null, markers: [`source:slack:D4:${ts(at("2026-11-29", 5))}`] }),
      ])
      .join("\n"),
  );
});

test("the window starts on 2026-11-09 and an item answered within the constant is marked", () => {
  expect(WINDOW_FROM).toBe(Date.parse("2026-11-09T00:00:00Z") / 1000);
  expect(ANSWERED_WITHIN).toBe(1800);
  const all = items();
  expect([...all.keys()].some((k) => k.startsWith("C3:"))).toBe(false);
  expect(all.get(`C1:${ts(root)}`)?.answeredFast).toBe(true);
  expect(all.get(`C1:${ts(at("2026-11-22"))}`)?.answeredFast).toBe(false);
});

test("a message in a conversation whose owner task is open is covered; before and after the task it is not", () => {
  const all = items();
  expect(all.get(`C2:${ts(D)}`)?.covered).toBe(false);
  expect(all.get(`C2:${ts(D + 3600)}`)?.covered).toBe(true);
  expect(all.get(`C2:${ts(D + 72000)}`)?.covered).toBe(false);
  // a DM's open task covers a later top-level message there, and the gmail marker on the same task is not a Slack conversation
  expect(all.get(`D1:${ts(at("2026-11-23", 120))}`)?.covered).toBe(true);
});

test("recorded filings split into owner tasks and waiting-on tasks", () => {
  const all = items();
  const dm = all.get(`D1:${ts(at("2026-11-23"))}`);
  expect([dm?.today, dm?.todayOwner, dm?.todayWaiting]).toEqual([true, false, true]);
  const c2 = all.get(`C2:${ts(D)}`);
  expect([c2?.today, c2?.todayOwner, c2?.todayWaiting]).toEqual([true, true, false]);
});

test("the owner's own messages are items of their own stratum: a todo filed from one is that message's, never the asker's", () => {
  const all = items();
  const promise = all.get(`D4:${ts(at("2026-11-29", 5))}`);
  expect([promise?.fromOwner, promise?.stratum, promise?.todayTodo, promise?.todayOwner, promise?.gated]).toEqual([true, "owner-filed", true, false, false]);
  expect([all.get(`D4:${ts(at("2026-11-29", 60))}`)?.stratum, all.get(`D4:${ts(at("2026-11-29", 60))}`)?.todayTodo]).toEqual(["owner", false]);
  // The ask before it filed nothing: the task is the owner's promise.
  expect(all.get(`D4:${ts(at("2026-11-29"))}`)?.today).toBe(false);
  expect(all.get(`C1:${ts(root + 600)}`)?.fromOwner).toBe(true);
});

test("a channel's size is the people seen writing: a small channel's quiet message is not gated, and the unsized gate still refuses it", () => {
  const all = items();
  const small = all.get(`C4:${ts(at("2026-11-24"))}`);
  expect([small?.addressing.conversation_size, small?.gated, small?.gatedUnsized]).toEqual([3, false, true]);
  const wide = all.get(`C5:${ts(at("2026-11-24"))}`);
  expect([wide?.addressing.conversation_size, wide?.gated, wide?.gatedUnsized]).toEqual([7, true, true]);
});

test("a DM's open task covers a later message from the same sender only, and the gate's cover needs a needs-response task the gate lets be filed", () => {
  const all = items();
  expect(all.get(`D2:${ts(at("2026-11-25", 60))}`)?.covered).toBe(false);
  expect(all.get(`D2:${ts(at("2026-11-25", 120))}`)?.covered).toBe(true);
  const reply = all.get(`C5:${ts(at("2026-11-24", 90))}`);
  expect([reply?.covered, reply?.coveredGate, reply?.coveredGateUnsized]).toEqual([true, false, false]);
  expect(all.get(`C2:${ts(D + 3600)}`)?.coveredGate).toBe(true);
  const pinned = all.get(`C6:${ts(at("2026-11-27", 90))}`);
  expect([pinned?.gated, pinned?.covered, pinned?.coveredGate]).toEqual([true, true, true]);
  const waiting = all.get(`C7:${ts(at("2026-11-28", 90))}`);
  expect([waiting?.gated, waiting?.coveredGate]).toEqual([true, true]);
});

test("an ask is answered fast only by the owner in its own conversation", () => {
  const all = items();
  expect(all.get(`D3:${ts(at("2026-11-26"))}`)?.answeredFast).toBe(false);
  expect(all.get(`D3:${ts(at("2026-11-26", 120))}`)?.answeredFast).toBe(true);
});

const P = (owner: boolean, waiting = false, any_filing = owner || waiting, covered = false): Pred => ({ owner, waiting, any_filing, covered });
const row = (o: Partial<Row> & { arm?: Pred | undefined }): Row => ({ id: o.id ?? "x", kind: "channel", stratum: "s", heldOut: true, weight: 1, asked: false, promised: false, fast: false, covered: false, ...o, arms: { a: "arm" in o ? o.arm : P(false) } });
const out = (r: Row, mode: Mode) => outcomeOf(r, "a", mode)?.o;

test("needs-a-task: an ask answered fast is dropped from the arm, an open task catches a miss", () => {
  expect(out(row({ asked: true, fast: true, arm: P(false) }), "needs_task")).toBeUndefined();
  expect(out(row({ asked: true, fast: true, arm: P(true) }), "needs_task")).toBeUndefined();
  expect(out(row({ asked: true, covered: true, arm: P(false, false, false, true) }), "needs_task")).toBe("tp");
  expect(outcomeOf(row({ asked: true, covered: true, arm: P(false, false, false, true) }), "a", "needs_task")?.credit).toBe(true);
  // cover the arm would not have had (its own gate refused the task) is no credit
  expect(out(row({ asked: true, covered: true, arm: P(false) }), "needs_task")).toBe("fn");
  expect(out(row({ asked: true, arm: P(false) }), "needs_task")).toBe("fn");
  expect(out(row({ asked: false, covered: true, arm: P(true, false, true, true) }), "needs_task")).toBe("fp");
  // a not-ask answered fast stays: a filing there is still wrong
  expect(out(row({ asked: false, fast: true, arm: P(true) }), "needs_task")).toBe("fp");
  expect(out(row({ asked: true, arm: undefined }), "needs_task")).toBeUndefined();
});

test("promises score against the waiting outcome, and the old scoring keeps the old rules", () => {
  expect(out(row({ promised: true, arm: P(false, true) }), "waiting")).toBe("tp");
  expect(out(row({ promised: true, fast: true, arm: P(false, false) }), "waiting")).toBe("fn");
  expect(out(row({ asked: true, arm: P(false, true) }), "waiting")).toBe("fp");
  // any_filing: asked or promised is the positive, nothing dropped, no credit
  expect(out(row({ promised: true, arm: P(false, true, true) }), "before_fix")).toBe("tp");
  expect(out(row({ asked: true, fast: true, covered: true, arm: P(false, false, false, true) }), "before_fix")).toBe("fn");
});

test("the owner's promises score against a todo and the owner's asks against waiting, on the owner's rows only", () => {
  const mine = (o: Partial<Row> & { arm?: Pred | undefined }) => row({ fromOwner: true, ...o });
  expect(out(mine({ ownerPromised: true, arm: { ...P(false), todo: true } }), "todo")).toBe("tp");
  expect(out(mine({ ownerPromised: true, arm: P(false) }), "todo")).toBe("fn");
  expect(out(mine({ arm: { ...P(false), todo: true } }), "todo")).toBe("fp");
  expect(out(mine({ ownerAsked: true, arm: P(false, true) }), "owner_waiting")).toBe("tp");
  expect(out(mine({ arm: P(false, true) }), "owner_waiting")).toBe("fp");
  // Each scoring reads its own rows: the owner's never count as asks or promises made to them, and the others' never as todos.
  for (const m of ["needs_task", "waiting", "before_fix"] as const) expect(out(mine({ ownerPromised: true, arm: P(true, true) }), m)).toBeUndefined();
  expect(out(row({ promised: true, arm: { ...P(false), todo: true } }), "todo")).toBeUndefined();
});

test("rates come weighted and unweighted, and a heavy item is listed with its bootstrap interval fixed per run", () => {
  const rows = [
    row({ id: "h", stratum: "heavy", weight: 200, asked: true, arm: P(false) }),
    row({ id: "t1", stratum: "light", weight: 1, asked: true, arm: P(true) }),
    row({ id: "t2", stratum: "light", weight: 1, asked: true, arm: P(true) }),
    row({ id: "f", stratum: "light", weight: 1, asked: false, arm: P(true) }),
  ];
  const m = metrics(rows, "a", "needs_task");
  expect(m.recall).toBe(0.01);
  expect(m.recall_unweighted).toBe(0.667);
  expect(m.precision).toBe(0.667);
  expect([m.tp, m.fp, m.fn]).toEqual([2, 1, 1]);
  // a task an arm only relied on is credit, not a filing
  const credit = metrics([row({ id: "c", asked: true, covered: true, arm: P(false, false, false, true) }), row({ id: "d", asked: true, arm: P(true) })], "a", "needs_task", false);
  expect([credit.tp, credit.covered_credit, credit.filed_weighted]).toEqual([2, 1, 1]);
  const moved = influential(rows, ["a"], "needs_task");
  expect(moved.filter((x) => x.metric === "recall").map((x) => [x.stratum, x.outcome, x.weight])).toEqual([["heavy", "fn", 200]]);
  expect(moved.some((x) => x.metric === "precision")).toBe(true);
  const even = Array.from({ length: 40 }, (_, n) => row({ id: `e${String(n)}`, stratum: "even", weight: 1, asked: true, arm: P(n % 2 === 0) }));
  expect(influential(even, ["a"], "needs_task")).toHaveLength(0);
  const a = interval(rows, "a", "needs_task", 200);
  expect(interval(rows, "a", "needs_task", 200)).toEqual(a);
  expect(a.recall?.[0]).toBeLessThanOrEqual(a.recall?.[1] ?? 0);
});

test("a model arm is covered only by a task whose own message that arm filed, or by a pin", () => {
  const at = (covers: Item["covers"]) => ({ covers }) as Item;
  const no = { owner: false, waiting: false, todo: false, refused: 0 };
  const yes = { main: { ...no, owner: true }, context: no };
  const waits = { main: { ...no, waiting: true }, context: no };
  const task = at([{ origin: "o", pin: false, refuse: true }]);
  expect(modelCovers(task, { o: yes })("main")).toBe(true);
  expect(modelCovers(task, { o: yes })("context")).toBe(false);
  expect(modelCovers(task, { o: waits })("main")).toBe(true);
  expect(modelCovers(task, {})("main")).toBe(false);
  expect(modelCovers(at([{ origin: null, pin: true, refuse: false }]), {})("context")).toBe(true);
});

test("a policy's predictions: the gate takes only owner tasks, never waiting", () => {
  const i = { today: true, todayOwner: true, todayWaiting: true, todayTodo: false, gated: true, gatedUnsized: true, covered: true, coveredGate: false, coveredGateUnsized: true } as Item;
  const no = { owner: false, waiting: false, todo: false, refused: 0 };
  const p = predsOf(i, { main: { ...no, owner: true, waiting: true }, context: { ...no, todo: true } }, (which) => which === "main");
  expect(p["today_gate"]).toEqual({ owner: false, waiting: true, any_filing: false, covered: false, todo: false });
  expect(p["model_main"]).toEqual({ owner: true, waiting: true, any_filing: true, covered: true, todo: false });
  expect(p["model_context"]).toEqual({ owner: false, waiting: false, any_filing: false, covered: false, todo: true });
  expect(p["today_gate_unsized"]?.covered).toBe(true);
  expect(predsOf(i)["model_main"]).toBeUndefined();
});

test("each item reads its earlier messages as intake_items shows them: a DM's recent lines, a thread's, none for a channel's top-level line or the owner's own", () => {
  const all = items();
  expect(all.get(`D4:${ts(at("2026-11-29", 5))}`)?.earlier).toEqual([]);
  const later = all.get(`D3:${ts(at("2026-11-26", 120))}`);
  expect(later?.earlier.map((e) => e.text)).toEqual(["an older thread", "ask three"]);
  expect(all.get(`D2:${ts(at("2026-11-25", 120))}`)?.earlier.map((e) => e.text)).toEqual(["ask one", "other sender"]);
  expect(all.get(`C2:${ts(D + 3600)}`)?.earlier.map((e) => e.text)).toEqual(["the ask"]);
  expect(all.get(`C2:${ts(D + 72000)}`)?.earlier.map((e) => e.text)).toEqual(["the ask", "any news"]);
  expect(all.get(`C1:${ts(root)}`)?.earlier).toEqual([]);
  expect(itemRow(later ?? ({} as Item), false)["earlier"]).toBeUndefined();
  expect(itemRow(later ?? ({} as Item), true)["earlier"]).toHaveLength(2);
});

test("the model's call is decided by Intake's own logic: the owner task's kind from whose message it is, the gate's refusal, a malformed call refused", () => {
  const all = items();
  const promise = all.get(`D4:${ts(at("2026-11-29", 5))}`) ?? ({} as Item);
  const call = (i: Item, d: Record<string, unknown>) => decidedOf(i, { decisions: [{ item: `slack:${i.ev.id}`, ...d }] });
  const owner = { outcome: "owner", title: "Send it", body: "Priority: medium." };
  expect(call(promise, owner)).toEqual({ judged: { owner: false, todo: true, waiting: false } });
  expect(call(all.get(`D4:${ts(at("2026-11-29"))}`) ?? ({} as Item), owner)).toEqual({ judged: { owner: true, todo: false, waiting: false } });
  expect(call(all.get(`C5:${ts(at("2026-11-24"))}`) ?? ({} as Item), owner)).toMatchObject({ refused: expect.stringContaining("not an ask of the owner") });
  expect(call(promise, { outcome: "waiting", waiting: [{ title: "U4 sends it" }] })).toEqual({ judged: { owner: false, todo: false, waiting: true } });
  expect(call(promise, { outcome: "owner" })).toMatchObject({ refused: expect.stringContaining("title and body") });
  expect(decidedOf(promise, { decisions: [] })).toMatchObject({ refused: expect.stringContaining("invalid arguments for intake_decide") });
  expect(decidedOf(promise, { decisions: [{ item: `slack:${promise.ev.id}`, outcome: "alert", text: "x", changed: "yes" }] })).toMatchObject({ refused: expect.stringContaining("invalid arguments") });
});
