import { afterAll, expect, test } from "bun:test";
import { z } from "zod";
import { comment, resumeWait } from "../../src/work/index.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// The wake gate: from the COMMIT of an owner comment to the agent's box row being launched (ADR 0024: a run is one turn in
// its computer, so the wake's own work ends where the launch is asked). The database's stamps are read on this process's
// clock. Between them: NOTIFY, the claim, the guard, the context and prompt, and the launch step.

const WAKES = 220;
const WARM_UP = 20;
const HANDBOOK = "Follow the owner's standing rules for triage and follow-ups. ".repeat(340).slice(0, 20_000);

const Stamps = z.object({ claimed: z.number() });

let w: LoopWorld | undefined;
afterAll(async () => {
  await w?.close();
});

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? Number.NaN;
};
const ms = (n: number) => Math.round(n * 10) / 10;

test(
  "wake to box launch p50 under 150 ms",
  async () => {
    w = await loopWorld({ manualBoxes: true });
    const l = w;
    const agent = await l.agent("bench");
    // Each launch reserves its spend: the caps are lifted so hundreds of wakes are never refused for them.
    const lift = (key: string) => ({ subject: { kind: "setting" as const, key }, value: 100_000, base: 0 });
    const saved = await l.core.settings.ownerSave(l.ws, l.ownerId, [lift("task_usd"), lift("spend_day_usd"), lift("spend_month_usd")], "board");
    if ("kind" in saved) throw new Error(saved.why);
    await l.q("update core.agents set handbook = $2 where id = $1", [agent, HANDBOOK]);
    for (let i = 0; i < 12; i++) await l.tool(agent, "conn", `tool_${String(i).padStart(2, "0")}`);
    const task = await l.task(agent, { title: "bench thread" });
    // Every input handled and no run live: the next comment's wake is the only work.
    // The box ends as the runner reports it, with the words the run says.
    const endBoxes = async () => {
      const rows = await l.q("select s.id, s.wait from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.state in ('launching', 'running')", [task]);
      for (const r of rows)
        await l.tx(async (t) => {
          await t.tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1", [r.id, JSON.stringify({ exit: "done", final: "Noted.", harnessSession: "thread-bench" })]);
          await resumeWait(t, String(r.wait), { exited: true });
        });
      return rows.length;
    };
    const quiet = async () => {
      for (let n = 0; n < 600; n++) {
        await endBoxes();
        if ((await l.q("select 1 from core.pending where task_id = $1 and live_run is null and acked = revision", [task])).length > 0) return;
        await Bun.sleep(50);
      }
      throw new Error("the agent never went quiet");
    };
    for (let i = 0; i < 40; i++) await l.tx((x) => comment(x, task, { body: `Earlier note ${i}: the vendor sent the revised quote for review.`, by: l.owner }));
    await quiet();

    // The database's clock against this process's, measured once (a container's clock can be off by far more than a
    // wake): its stamps then read on the same clock as the commit and the request.
    const offsets: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const db = z.number().parse((await l.q("select (extract(epoch from clock_timestamp()) * 1000)::float8 as t"))[0]?.t);
      offsets.push(db - performance.timeOrigin - (t0 + performance.now()) / 2);
    }
    const skew = pct(offsets, 50);
    const local = (dbMs: number) => dbMs - performance.timeOrigin - skew;

    // The launch request is visible to the launcher when its transaction commits: its `sandbox` notification is the end mark.
    // Each box's first notification, by its id (the channel also carries other boxes' changes).
    const notified = new Map<string, number>();
    const listening = await l.core.store.listen("sandbox", { notify: (id) => void (notified.has(id) || notified.set(id, performance.now())), reconnected: () => undefined });
    const rows: { total: number; claim: number; guard: number }[] = [];
    for (let i = 0; i < WAKES; i++) {
      const boxes = Number((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n);
      const attempts = (await l.attempts(task)).length;
      await l.tx((x) => comment(x, task, { body: `Message ${i}: what changed since the last update?`, by: l.owner }));
      const committed = performance.now();
      await until("the box is launched", async () => Number((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n) > boxes || undefined, 30_000);
      await quiet();
      // No wasted wakes: one comment is one attempt and one box.
      expect((await l.attempts(task)).length).toBe(attempts + 1);
      expect(Number((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n)).toBe(boxes + 1);
      const t = Stamps.parse(
        (
          await l.q(
            `select (extract(epoch from a.started_at) * 1000)::float8 as claimed
             from core.attempts a where a.task_id = $1 order by a.started_at desc limit 1`,
            [task],
          )
        )[0],
      );
      const box = String((await l.q("select id from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0]?.id);
      const launched = z.number().parse(notified.get(box));
      rows.push({ total: launched - committed, claim: local(t.claimed) - committed, guard: launched - local(t.claimed) });
    }
    await listening.close();
    const measured = rows.slice(WARM_UP);
    const col = (k: keyof (typeof rows)[number]) => measured.map((r) => r[k]);
    const p50 = pct(col("total"), 50);
    console.log(
      JSON.stringify({
        wakes: measured.length,
        wake_to_launch_ms: { p50: ms(p50), p90: ms(pct(col("total"), 90)), p99: ms(pct(col("total"), 99)) },
        segments_p50_ms: { claim: ms(pct(col("claim"), 50)), claim_to_launch: ms(pct(col("guard"), 50)) },
      }),
    );
    expect(p50).toBeLessThan(150);
  },
  { timeout: 300_000 },
);
// ci: exercises this tier on the PR (reverted before merge)
