// Tasks' board and its writes: one read of GET /api/board (the cache entry the frame shares), changed in place at once by a
// write and settled by the next read, and every action a row, card, drawer or key takes, each with its toast and Undo.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEvents } from "./events";
import { BUCKETS, BUCKET_NAMES, tasksApi, type Board, type Bucket, type Card, type Planned, type TaskPlan } from "./kernel-tasks";
import { parkOf } from "./own-tasks";
import { QUERIES, useQuery } from "./queries";
import { addDays, dayDate, todayIn } from "./util";

export type Toast = (text: string, action?: { label: string; run: () => void }) => void;

/** A write's change shown before the board says so: a task gone from its list, or moved to another bucket. */
type Local = { gone: ReadonlySet<string>; moved: ReadonlyMap<string, Bucket>; /** A bucket's cards in the order just chosen. */ ranked: ReadonlyMap<Bucket, readonly string[]> };
const NONE: Local = { gone: new Set(), moved: new Map(), ranked: new Map() };

/** `cards` with the ones `ids` names first, in that order; the rest keep their place after them. */
const rankedBy = <C extends { id: string }>(cards: C[], ids: readonly string[] | undefined): C[] => {
  if (!ids) return cards;
  const at = (c: C) => (ids.includes(c.id) ? ids.indexOf(c.id) : ids.length);
  return [...cards].sort((a, b) => at(a) - at(b));
};

function applyLocal(b: Board, l: Local): Board {
  if (!l.gone.size && !l.moved.size && !l.ranked.size) return b;
  const all = BUCKETS.flatMap((k) => b.buckets[k]);
  const buckets = Object.fromEntries(BUCKETS.map((k) => [k, rankedBy(all.filter((c) => !l.gone.has(c.id) && (l.moved.get(c.id) ?? BUCKETS.find((x) => b.buckets[x].includes(c))) === k), l.ranked.get(k))])) as Board["buckets"];
  return { ...b, buckets, work: b.work.filter((c) => !l.gone.has(c.id)) };
}

export function useTasks(toast: Toast, onSignIn: () => void) {
  const q = useQuery(QUERIES.board, onSignIn);
  const [local, setLocal] = useState<Local>(NONE);
  // Writes in flight: the board's reads keep the local change until the last one has been read back.
  const flying = useRef(0);
  const board = useMemo(() => (q.data ? applyLocal(q.data, local) : null), [q.data, local]);
  const boardRef = useRef(board);
  boardRef.current = board;
  const reload = q.reload;
  // Events come in bursts (an agent's every step): one read once they settle.
  const soon = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(soon.current), []);
  useEvents(["tasks", "fleet"], () => (clearTimeout(soon.current), (soon.current = setTimeout(() => void reload(), 1_000))));

  const fail = (what: string) => (e: unknown) => toast(`Couldn't ${what}: ${(e as Error).message}`);
  /** Shows `l` now, runs the write, reads the board back and drops `l`; a failure says so and puts the task back. */
  const write = useCallback(async <T,>(l: Partial<Local>, run: () => Promise<T>, what: string): Promise<T | undefined> => {
    flying.current++;
    setLocal((cur) => ({ gone: new Set([...cur.gone, ...(l.gone ?? [])]), moved: new Map([...cur.moved, ...(l.moved ?? [])]), ranked: new Map([...cur.ranked, ...(l.ranked ?? [])]) }));
    try {
      return await run();
    } catch (e) {
      fail(what)(e);
      return undefined;
    } finally {
      await reload();
      if (--flying.current === 0) setLocal(NONE);
    }
  }, [reload]);
  const undo = (what: string, run: () => Promise<unknown>) => ({ label: "Undo", run: () => void run().then(() => reload(), fail("undo")) });
  const today = () => todayIn(boardRef.current?.timezone);
  /** Undo puts back only what a move changes (its bucket, day, place and start): a priority or labels edited since stay. */
  const placeOf = ({ bucket, planOn, rank, since }: Planned["undo"]): TaskPlan => ({ bucket, planOn, rank, since });
  const planned = (c: Card, p: TaskPlan, moved: Bucket | undefined, text: string) =>
    write<Planned>(moved ? { moved: new Map([[c.id, moved]]) } : {}, () => tasksApi.plan(c.id, p), "move").then((r) => r && toast(text, undo("move", () => tasksApi.plan(c.id, placeOf(r.undo)))));

  const actions = {
    done: (c: Card) => write({ gone: new Set([c.id]) }, () => tasksApi.close(c.id, "done"), "update").then((r) => r && toast(`${c.title} · done`, undo("update", () => tasksApi.reopen(c.id)))),
    dismiss: (c: Card) => write({ gone: new Set([c.id]) }, () => tasksApi.close(c.id, "cancelled"), "dismiss").then((r) => r && toast(`${c.title} · dismissed`, undo("dismiss", () => tasksApi.reopen(c.id)))),
    reopen: (c: Card) => write({}, () => tasksApi.reopen(c.id), "reopen").then((r) => r && toast(`${c.title} · reopened`)),
    /** Into a bucket by hand: any planned day is cleared, so it stays where it was put. Tomorrow is dated, so it returns to Today on the day. */
    move: (c: Card, to: Bucket) => planned(c, { bucket: to, planOn: to === "tomorrow" ? addDays(today(), 1) : null }, to, `Moved to ${BUCKET_NAMES[to]}`),
    /** Later until `date`: parked by how far off it is, back in Today on the day. */
    later: (c: Card, date: string) => {
      const at = parkOf(today(), date);
      return at === "today" ? actions.move(c, "today") : planned(c, { bucket: at, planOn: date }, at, `Later · back on ${dayDate(date)}`);
    },
    /**
     * Puts `c` in `bucket` among `ids` (the bucket's cards in their new order, `c` where it was dropped): one write, moved there first when it
     * is elsewhere or `reset` says its place is wrong (a dated card dropped into Later loses its date). Undo is one write too: it puts `c` back
     * where it was in the order it left (`source`, its old bucket's cards).
     */
    place: async (c: Card, bucket: Bucket, ids: string[], opts: { reset?: boolean; source?: string[] } = {}) => {
      const was = (boardRef.current?.buckets[bucket] ?? []).map((x) => x.id);
      const from = BUCKETS.find((b) => boardRef.current?.buckets[b].some((x) => x.id === c.id)) ?? bucket;
      if (from === bucket && !opts.reset && ids.length === was.length && ids.every((id, i) => id === was[i])) return;
      const move = from === bucket && !opts.reset ? undefined : { task: c.id, bucket, planOn: bucket === "tomorrow" ? addDays(today(), 1) : null };
      const r = await write({ ...(move ? { moved: new Map([[c.id, bucket]]) } : {}), ranked: new Map([[bucket, ids]]) }, () => tasksApi.order(ids, move), move ? "move" : "rank");
      if (!r) return;
      const back = r.undo;
      toast(move ? `Moved to ${BUCKET_NAMES[bucket]}` : `${c.title} · ranked`, undo("move", async () => {
        if (!back) return void (await tasksApi.order(was));
        // The task goes back to its stored bucket, day and carried-over count, at the place it held among the cards it left. A card
        // that closed or moved on since refuses the order: the task still goes back, with the place it held.
        const home = opts.source ?? [];
        if (home.length && back.bucket) {
          try {
            return void (await tasksApi.order(home, { task: c.id, bucket: back.bucket, planOn: back.planOn, since: back.since }));
          } catch {
            // falls through to the single-task restore
          }
        }
        await tasksApi.plan(c.id, placeOf(back));
      }));
    },
    someday: (c: Card) => planned(c, { bucket: "backlog", planOn: null }, "backlog", "Moved to Later, no date"),
    /** Hands a task over (the previous holder's run stops); Undo hands it back, and to the owner into the bucket it left. */
    assign: (c: Card, to: string, note?: string) => {
      const name = to === "me" ? "you" : boardRef.current?.assignees.find((a) => a.key === to)?.name ?? "the agent";
      return write({ gone: new Set(c.assignee === "me" && to !== "me" ? [c.id] : []) }, () => tasksApi.assign(c.id, to, note), "assign").then((r) => {
        if (r === undefined) return;
        // The kernel answers who held it and, for the owner's own task, the placement the hand-over cleared.
        const { undo: was } = r;
        const back = async () => {
          await tasksApi.assign(c.id, was.to);
          if (was.plan?.bucket) await tasksApi.plan(c.id, placeOf(was.plan));
        };
        toast(to === "me" ? `${c.title} · back on your list` : `${c.title} · handed to ${name}`, c.assignee ? undo("assign", back) : undefined);
      });
    },
    merge: (c: Card, into: Card) => write({ gone: new Set([c.id]) }, () => tasksApi.merge(c.id, into.id), "merge").then((r) => r && toast(`Merged into ${into.title}`, { label: "Open", run: () => void (location.hash = `#/t/${into.identifier}`) })),
    retry: (c: Card) => write({}, () => tasksApi.retry(c.id), "retry").then((r) => r && toast(`${c.title} · trying again`)),
    /** Stops the running work; the task stays open. */
    stop: (c: Card, run: string) => write({}, () => tasksApi.stop(c.id, run), "stop").then((r) => r && toast(r.stopped ? `${c.title} · stopped` : `${c.title} · nothing was running`)),
    /** Today's carried-over tasks, all at once, to Tomorrow: dated tomorrow in the board's zone, so they return to Today on the day. */
    carryOn: (cards: Card[]) => {
      const date = addDays(today(), 1);
      return write({ moved: new Map(cards.map((c) => [c.id, "tomorrow" as Bucket])) }, () => Promise.all(cards.map((c) => tasksApi.plan(c.id, { bucket: "tomorrow", planOn: date }))), "move").then((r) => r && toast(`Moved ${cards.length} to Tomorrow`));
    },
    /** Whether the task was added: a failed add hands the typed title back to the quick-add. */
    add: async (title: string, bucket: Bucket): Promise<boolean> => {
      try {
        await tasksApi.create({ title, assignee: "me", bucket, ...(bucket === "tomorrow" ? { planOn: addDays(today(), 1) } : {}) });
      } catch (e) {
        fail("add")(e);
        return false;
      }
      toast(`Added to ${BUCKET_NAMES[bucket]}`);
      await reload();
      return true;
    },
  };
  return { board, error: q.error, stale: q.stale, reload, actions };
}

export type TasksState = ReturnType<typeof useTasks>;
