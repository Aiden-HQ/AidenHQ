import { afterEach, expect, test } from "bun:test";
import { askConnect, connectRows, type AttemptCtx } from "../../src/work/index.ts";
import { closeSignin, setup } from "../signin-world.ts";
import { until } from "../until.ts";

afterEach(closeSignin);

const CHAT = "/#/chat/chief?task=1";
const kind = (body: unknown) => (typeof body === "object" && body !== null && "kind" in body ? String(body.kind) : "");

async function rig() {
  const s = await setup();
  const w = s.w;
  const agent = await w.agent("chief");
  const runs: string[][] = [];
  w.bodies.set(agent, async (a: AttemptCtx) => {
    runs.push(a.inputs.map((i) => kind(i.body)));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  const ask = (access: string) => w.tx((x) => askConnect(x, w.host.signin, task, [{ connection: "sgn-dyn", label: "Dyn", access }]));
  const rows = () => w.tx((x) => connectRows(x.tx, x.ws, task));
  const woke = () => w.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [task]);
  return { ...s, task, runs, ask, rows, woke };
}

test("a failed sign-in is kept for its chat and returns there; the sign-in that lands wakes the chat once", async () => {
  const s = await rig();
  expect(await s.ask("mail")).toBeUndefined();

  const { back } = await s.authorize("sgn-dyn", { return_to: CHAT });
  back.searchParams.delete("code");
  back.searchParams.set("error", "access_denied");
  const failed = await s.land(back);
  expect(failed.status).toBe(303);
  expect(failed.headers.get("location")).toEndWith(CHAT);
  await until("the chat hears why", async () => (await s.rows())[0]?.failed?.includes("access_denied") === true);
  expect(await s.woke()).toHaveLength(0);

  const again = await s.authorize("sgn-dyn", { return_to: CHAT });
  await s.land(again.back);
  await s.w.settled(s.task, 2);
  expect(s.runs[1]).toContain("wait.ended");
  // The same callback again, and another sign-in afterwards, wake nothing more.
  await s.land(again.back);
  await s.connect("sgn-dyn");
  expect(await s.woke()).toHaveLength(1);
  expect((await s.rows())[0]?.endedAt).toBeDefined();

  // Asked again once connected: answered at once, with no wake.
  expect(await s.ask("mail")).toMatchObject({ connection: "sgn-dyn" });
  expect(await s.woke()).toHaveLength(1);
});

test("a sign-in without the access asked for, or on another account, wakes nothing", async () => {
  const s = await rig();
  await s.ask("files");
  await s.connect("sgn-dyn");
  await until("the status lands", async () => (await s.status("sgn-dyn"))?.status === "connected");
  await s.w.settled(s.task, 1);
  expect(await s.w.host.signin.holds("sgn-dyn", { scopes: ["files"] })).toBe("no_access");
  expect(await s.woke()).toHaveLength(0);

  await s.w.tx((x) => askConnect(x, s.w.host.signin, s.task, [{ connection: "sgn-dyn", label: "Dyn", account: "work" }]));
  await s.connect("sgn-dyn", { account: "other" });
  expect(await s.woke()).toHaveLength(0);
  await s.connect("sgn-dyn", { account: "work" });
  await s.w.settled(s.task, 2);
  expect(await s.woke()).toHaveLength(1);
});
