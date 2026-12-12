// Product telemetry's Board health (docs/operations/telemetry.md): the browser counts a fixed catalogue of actions (outcome and
// latency bucket) and the live stream's fallback time, and posts the counts at most once a minute. The kernel adds them up per UTC
// hour in memory and logs each hour once it closes (and the part hour on stop) as one `board.health` event, which the exporter
// (telemetry.ts) sends like any other. Action names are checked against the contract's catalogue here; any other is `other`.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../events/index.ts";
import { type WorkspaceId, log } from "../kinds/index.ts";
import { BOARD_ACTIONS, BoardAction, BoardActionCounts, BoardLive, BoardOutcome, LATENCY_MS, type BoardAction as Action } from "../kinds/telemetry.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";

export const BOARD_HEALTH = "board.health";
// `from`: when the earliest of these counts began, in the browser that took it; the exporter drops an entry that began before the
// last consent boundary, so counts taken while telemetry was off never go out after it is on again.
export const BoardHealthBody = z.strictObject({ hour: z.iso.datetime(), from: z.iso.datetime(), actions: z.array(BoardActionCounts).max(BOARD_ACTIONS.length), live: BoardLive });

const HOUR_MS = 3_600_000;
const TICK_MS = 60_000;
/** What one post may add at most: a minute's counts from one tab, with room for a tab that was asleep. */
const MOST_PER_POST = 10_000;
const MOST_SECONDS_PER_POST = 3_600;

/** One post as the browser sends it (board/contract.ts `BoardHealthInput`): names are only strings until checked here. */
export type BoardHealthPost = {
  /** Seconds since this tab began these counts (its last post, or its load). */
  age_s: number;
  actions: { action: string; outcomes: Record<string, number>; ms: number[] }[];
  live: { visible_s: number; polling_s: number; resets: number; drops: number };
};

type Counts = { outcomes: Partial<Record<z.infer<typeof BoardOutcome>, number>>; ms: number[] };
const int = (n: unknown, most: number) => (typeof n === "number" && Number.isFinite(n) ? Math.min(most, Math.max(0, Math.round(n))) : 0);
const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

export function startBoardHealth(d: { store: Store; ws: WorkspaceId; view: Pick<SettingsView, "get" | "onChange">; /** The exporter's last verdict (the server's opt-out included). */ sending(): boolean; now?(): number }) {
  const now = d.now ?? Date.now;
  const on = () => d.view.get(d.ws, "telemetry") !== "off" && d.sending();
  let hour = hourOf(now());
  let actions = new Map<Action, Counts>();
  let live = { visible_s: 0, polling_s: 0, resets: 0, drops: 0 };
  let from: number | null = null;
  const empty = () => actions.size === 0 && Object.values(live).every((v) => v === 0);
  const clear = () => {
    from = null;
    actions = new Map();
    live = { visible_s: 0, polling_s: 0, resets: 0, drops: 0 };
  };

  /** What was counted for the hour, taken (synchronously, so a post landing meanwhile starts the next count). */
  function take(): z.infer<typeof BoardHealthBody> | null {
    if (empty()) return null;
    const body = BoardHealthBody.parse({ hour: new Date(hour).toISOString(), from: new Date(from ?? now()).toISOString(), actions: [...actions].map(([action, c]) => ({ action, outcomes: c.outcomes, ms: c.ms })), live });
    clear();
    return body;
  }
  /** One hour's counts logged. Several entries for one hour add up at the receiver. */
  const write = (body: z.infer<typeof BoardHealthBody>) =>
    d.store.tx((tx) => append(tx, d.ws, { source: "core", sourceId: `${BOARD_HEALTH}:${body.hour}:${randomUUID()}`, kind: BOARD_HEALTH, actor: { kind: "system" }, body }));

  async function flush(): Promise<void> {
    const body = take();
    if (body) await write(body);
  }

  /** A new hour: the last one is logged. */
  async function roll(): Promise<void> {
    const h = hourOf(now());
    if (h === hour) return;
    const body = take();
    hour = h;
    if (body) await write(body);
  }
  const rolling = () => roll().catch((err: unknown) => log("error", "telemetry", "logging the board's health failed", err));
  const tick = setInterval(() => void rolling(), TICK_MS);
  // Off: what was counted is dropped, never logged later.
  const offChange = d.view.onChange((w, keys) => w === d.ws && keys.includes("telemetry") && !on() && clear());

  return {
    /** One post from a Board tab: counted only while telemetry is on, each name checked against the catalogue. */
    async add(p: BoardHealthPost): Promise<void> {
      if (!on()) return;
      // A tab that held its counts longer than this (asleep) can't say when they began closely enough: dropped, never dated later.
      if (!(typeof p.age_s === "number" && p.age_s >= 0 && p.age_s <= MOST_SECONDS_PER_POST)) return;
      const began = now() - Math.round(p.age_s) * 1000;
      // Counts begun before the exporter's last consent boundary were taken while telemetry was off: dropped alone, so they
      // never mark the hour's other counts as stale.
      const found = (await d.store.pool.query("select cut_at from core.telemetry where workspace_id = $1", [d.ws])).rows[0]?.cut_at;
      const cut = found instanceof Date ? found.getTime() : null;
      if (cut !== null && began < cut) return;
      await rolling();
      // Turned off while this post waited: it is not counted.
      if (!on()) return;
      // A boundary moved past what was pending (an opt-out came and went): those counts are dropped, never this hour's later ones.
      if (cut !== null && from !== null && from < cut) clear();
      from = from === null ? began : Math.min(from, began);
      for (const a of p.actions) {
        const parsed = BoardAction.safeParse(a.action);
        const name = parsed.success ? parsed.data : "other";
        // A bucket list of the wrong length is from another release's Board: its timings can't be placed.
        if (a.ms.length !== LATENCY_MS.length + 1) continue;
        const c = actions.get(name) ?? { outcomes: {}, ms: Array<number>(LATENCY_MS.length + 1).fill(0) };
        for (const [k, v] of Object.entries(a.outcomes)) {
          const o = BoardOutcome.safeParse(k);
          if (o.success) c.outcomes[o.data] = (c.outcomes[o.data] ?? 0) + int(v, MOST_PER_POST);
        }
        a.ms.forEach((v, i) => (c.ms[i] = (c.ms[i] ?? 0) + int(v, MOST_PER_POST)));
        actions.set(name, c);
      }
      live = {
        visible_s: live.visible_s + int(p.live.visible_s, MOST_SECONDS_PER_POST),
        polling_s: live.polling_s + int(p.live.polling_s, MOST_SECONDS_PER_POST),
        resets: live.resets + int(p.live.resets, MOST_PER_POST),
        drops: live.drops + int(p.live.drops, MOST_PER_POST),
      };
    },
    /** The hour so far, logged (a stop; the tests). */
    flush,
    async stop(): Promise<void> {
      clearInterval(tick);
      offChange();
      await flush().catch((err: unknown) => log("error", "telemetry", "logging the board's health failed", err));
    },
  };
}
