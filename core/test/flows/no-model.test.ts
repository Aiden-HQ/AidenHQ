import { expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { modelHasWorked } from "../../src/board/index.ts";
import { append } from "../../src/events/index.ts";
import { Selector, syncRoutineSubscription } from "../../src/work/index.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";

setDefaultTimeout(30_000);

test("until a model has worked nothing runs and routines file nothing; then work starts, and a later outage holds nothing back", async () => {
  const w = await world({ modelWorked: modelHasWorked });
  try {
    w.clock.frozenAt = Date.UTC(2026, 11, 20, 12, 0);
    // The scheduler's own pass may have read the clock before it stopped: it is over before there is a schedule to count.
    await w.core.pass();
    await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'models', 'official', 'kernel', 'loaded') on conflict do nothing", [w.ws]);
    await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'openrouter', 'models', '{\"kind\":\"kernel\"}', 'needs_connect') on conflict (workspace_id, name) do update set status = 'needs_connect'", [w.ws]);
    const agent = await w.agent("worker");
    const schedule = async (key: string, cron: string | null, next: Date) =>
      z.string().parse((await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, $4, $5, $6, 'm', $7) returning id", [w.ws, agent, JSON.stringify({ title: key }), cron, cron ? "UTC" : null, next, `m.${key}`]))[0]?.id);
    const daily = await schedule("daily", "0 9 * * *", new Date(Date.UTC(2026, 11, 19, 9, 0)));
    const onCheck = await schedule("checks", null, new Date(8.64e15));
    await w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "m.checks", agent, schedule: onCheck, filter: Selector.parse({ connection: "core", resource: "*", kind: ["deploy.settled"] }) }));
    const deployed = (id: string) => w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: id, kind: "deploy.settled", actor: { kind: "system" }, taskId: asked, body: { release: id } }));
    const routineTasks = async () => (await w.q("select 1 from core.tasks where created_by->>'kind' = 'schedule'")).length;
    const readUpTo = () => w.q("select s.position >= h.position as all from core.subscriptions s join events.heads h using (workspace_id) where s.routine = 'm.checks'").then((r) => r[0]?.all);

    const asked = await w.task(agent);
    await deployed("h1");
    await w.core.pass();
    await w.core.pass();
    expect(w.calls.get(agent)).toBeUndefined();
    expect(await w.attempts(asked)).toEqual([]);
    expect(await routineTasks()).toBe(0);
    expect(await readUpTo()).toBe(true);
    expect((await w.events("schedule.skipped")).map((e) => e.body)).toEqual([expect.objectContaining({ schedule: daily, slots: 2, why: "no model has worked yet" })]);

    // The model works: what was owed starts on the next pass; the slots and events that passed meanwhile stay passed.
    await w.q("update core.connections set status = 'connected', last_ok_at = now() where name = 'openrouter'");
    await w.core.pass();
    await w.settled(asked);
    expect(await routineTasks()).toBe(0);
    w.clock.frozenAt = Date.UTC(2026, 11, 21, 9, 1);
    await w.core.pass();
    expect(await routineTasks()).toBe(1);
    await deployed("h2");
    await until("the event routine files its standing task", async () => (await w.core.pass(), (await routineTasks()) === 2));

    // It stops later: the install has had a model, so runs start and meet the provider's own pause.
    await w.q("update core.connections set status = 'needs_connect' where name = 'openrouter'");
    await w.settled(await w.task(agent));
  } finally {
    await w.close();
  }
});
