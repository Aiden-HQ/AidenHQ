import { randomUUID } from "node:crypto";
import { Refused, text, z, type HostApi } from "@aidenhq/core-sdk";
import * as bridge from "./bridge.ts";
import { type CommandRequest, type PageResult, type State } from "./contract.ts";
import { ask, ended, hold, interrupt, lock, openHandoff, reached, read, settle, start, unheard, type Control, type Handoff } from "./store.ts";

// One browser, one holder: a task, or the owner on their page. The stored row (store.ts) is the truth; the service is brought to it
// (`sync`) and refuses anything asked under an older generation, so a late step never acts for a holder that lost the browser.

type Op = z.output<typeof CommandRequest>["command"];
type Page = z.output<typeof PageResult>;
type ServiceState = z.output<typeof State>;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const DUE = "browser.due";
const RESTARTED = "The browser started again, so its open pages are gone (sign-ins are kept). Open the page again.";
const HANDS = "the browser changed hands before this step, so nothing was done: try again to wait your turn";
const OWNER_PAGE = { id: "browser", label: "Open the browser" };

/** The row, locked, once this kernel process has taken it up: after a restart no holder is carried over, and what the owner was asked stays open. */
async function begin(ctx: HostApi): Promise<void> {
  const { id } = await ctx.host("kernel.boot", {});
  if ((await read(ctx.db)).boot === id) return;
  await ctx.db.tx(async (q) => {
    const c = await lock(q);
    if (c.boot === id) return;
    // A step the last process never saw the end of may have happened.
    await q.query("update control set boot = $1, uncertain = uncertain or running is not null", [id]);
    if (c.holder !== "free") await hold(q, c, { holder: "free" }, "interrupted: AidenHQ restarted");
  });
}

/** The service's state now. A browser that started again ends whatever the last one was doing. */
async function observe(ctx: HostApi): Promise<ServiceState> {
  for (;;) {
    const was = (await read(ctx.db)).instance;
    const s = await bridge.state(ctx);
    if (s.instanceId === was) return s;
    const saved = await ctx.db.tx(async (q) => {
      const c = await lock(q);
      // Another call saw a start meanwhile: this answer may be the older one.
      if (c.instance !== was) return false;
      if (was !== null) await interrupt(q, c, "interrupted: the browser started again");
      await q.query("update control set instance = $1", [s.instanceId]);
      return true;
    });
    if (saved) return s;
  }
}

/** Tells the service who holds the browser, until it has the newest. */
async function sync(ctx: HostApi, seen?: ServiceState): Promise<void> {
  let s = seen ?? (await observe(ctx));
  for (let i = 0; i < 5; i++) {
    const c = await read(ctx.db);
    if (s.generation > c.generation) await ctx.db.query("update control set generation = $1 where generation = $2", [s.generation + 1, c.generation]);
    else if (s.instanceId === c.instance && s.generation === c.generation) {
      await ctx.db.query("update control set acked = generation where generation = $1", [c.generation]);
      return;
    } else if (s.instanceId === c.instance) {
      const r = await bridge.control(ctx, { instanceId: s.instanceId, expectedGeneration: s.generation, generation: c.generation, mode: c.holder === "free" ? "none" : c.holder, ...(c.viewer ? { controllerId: c.viewer } : {}) });
      if (r.ok) {
        await ctx.db.query("update control set acked = $1, uncertain = uncertain or $2 where generation = $1", [r.generation, r.interrupted]);
        if ((await read(ctx.db)).generation === r.generation) return;
      } else if (r.code !== "stale_generation" && r.code !== "stale_instance") throw new Error(`the browser did not change hands: ${r.message}`);
    }
    s = await observe(ctx);
  }
  throw new Error("the browser changed hands too often to follow");
}

const Told = z.object({ id: z.string(), task: z.string(), outcome: z.enum(["done", "skipped", "expired", "interrupted"]) });
const OUTCOMES: Record<z.infer<typeof Told>["outcome"], string> = {
  done: "The owner finished in the browser and gave it back. Take a new snapshot to see where the page stands.",
  skipped: "The owner skipped this step. Go on without it, or say plainly what stays undone.",
  expired: "The owner did not get to it in an hour, so the browser was freed. Say plainly what stays undone, or ask again if it is still worth their time.",
  interrupted: "The browser started again while the owner was being asked. Open the page again, and hand it over again if it is still needed.",
};

/** Tells the tasks: the one whose question ended, and those that waited their turn. Each stays owed until it is told. */
async function tellTasks(ctx: HostApi): Promise<void> {
  const told = await ctx.db.query("select id, task, outcome from handoffs where outcome is not null and asked and told_at is null");
  for (const row of told.rows) {
    const r = Told.parse(row);
    await ctx.host("owner.settle", { key: r.id, task: r.task, label: "what you asked the owner to do in the browser", outcome: OUTCOMES[r.outcome] });
    await ctx.db.query("update handoffs set told_at = now() where id = $1", [r.id]);
  }
  const turns = await ctx.db.query("select turn, outcome from ended_turns order by turn");
  for (const row of turns.rows) {
    const r = Turn.parse(row);
    await ctx.host("waits.end", { key: turnKey(r.turn), outcome: r.outcome });
    await ctx.db.query("delete from ended_turns where turn = $1", [r.turn]);
  }
}
const Turn = z.object({ turn: z.coerce.number(), outcome: z.string() });
const turnKey = (turn: number) => `turn:${turn}`;

/** After a change is saved: the service first (a holder that lost the browser stops), then the tasks. What fails now is done by the next minute's work pass. */
async function settleSoon(ctx: HostApi): Promise<void> {
  try {
    await sync(ctx);
    await tellTasks(ctx);
  } catch {
    // ignore: the row is saved and says what is owed; the work pass does it
  }
}

const taskOf = (ctx: HostApi): string => {
  if (!ctx.call.ref) throw new Refused("only an agent's own run uses the browser");
  return ctx.call.ref.task;
};

/** The task no longer waits on this question: it was answered in words. */
const answered = async (ctx: HostApi, h: Handoff) => h.asked && !(await ctx.host("owner.waiting", { key: h.id, task: h.task })).waiting;

/** Takes the browser for the calling task, or waits its turn: refused with why, and the task woken when the browser is free. `over`: its question, found answered. */
async function claim(ctx: HostApi, task: string, step?: string, over?: string): Promise<Control> {
  const got = await ctx.db.tx(async (q) => {
    const c = await lock(q);
    let h = await openHandoff(q);
    if (h && h.id === over) {
      await settle(q, h, "replied");
      h = undefined;
    }
    if (h?.task === task) return { asked: h };
    if (h || c.holder === "owner" || (c.holder === "agent" && c.task !== task)) return { turn: c.turn, by: h || c.holder === "owner" ? "the owner" : "another task" };
    if (c.busy) return { why: "your last step in the browser is still running: make one at a time" };
    const mine = c.holder === "agent" ? c : await hold(q, c, { holder: "agent", task });
    if (step) await start(q, step);
    return { mine };
  });
  if (got.mine) return got.mine;
  if (got.asked) {
    if (!(await answered(ctx, got.asked))) throw new Refused("you asked the owner to act in the browser and have not heard back. End your turn: the answer wakes you");
    // Answered in words, and this run is the one that answer woke: its event may still be on its way here.
    return claim(ctx, task, step, got.asked.id);
  }
  if (got.turn === undefined) throw new Refused(got.why);
  const key = turnKey(got.turn);
  await ctx.host("waits.arm", { key, label: "the browser to be free", resume: true });
  // It may have come free between the look and the wait: then this wait has nothing left to end it.
  if ((await read(ctx.db)).turn !== got.turn) await ctx.host("waits.end", { key, outcome: "the browser is free" });
  throw new Refused(`the browser is in use by ${got.by}. End your turn: you are woken when it is free`);
}

function running(s: ServiceState): void {
  if (s.profile === "held") throw new Refused("the browser is off: this version cannot open its saved sign-ins safely. The owner can see why on the Browser page");
  if (s.browser !== "up") throw new Refused(s.browser === "starting" ? "the browser is starting: try again in a minute" : "the browser is not running. The owner can see it on the Browser page");
}

/**
 * One step in the browser for the calling task. Refused when nothing was done. Anything that may have happened throws a plain error, which the
 * kernel records as unknown: a step is never made twice.
 */
export async function step(ctx: HostApi, op: Op): Promise<Page> {
  const task = taskOf(ctx);
  const id = ctx.call.effectKey ?? randomUUID();
  await begin(ctx);
  const s = await reach(ctx);
  running(s);
  const mine = await claim(ctx, task, id);
  let how: Parameters<typeof ended>[2] = "refused";
  try {
    await handed(ctx, s);
    const now = await read(ctx.db);
    if (now.instance !== s.instanceId) throw new Refused(RESTARTED);
    if (now.generation !== mine.generation) throw new Refused(HANDS);
    how = "unknown";
    const r = await bridge.command(ctx, { instanceId: s.instanceId, generation: mine.generation, id, command: op });
    if (r.ok && r.state === "done") return (how = "done"), r.result;
    if (r.ok || r.code === "timeout") throw new Error("the browser did not say how this step ended: it may have happened. Take a snapshot before going on");
    // The text may be in the field although Enter was not pressed.
    if (r.code === "failed" && op.op === "type" && op.submit) throw new Error(r.message);
    how = "refused";
    if (r.code === "stale_instance") throw new Refused(RESTARTED);
    if (r.code === "stale_generation" || r.code === "wrong_mode") throw new Refused(HANDS);
    if (r.code === "stale_ref") throw new Refused(`the page changed since your snapshot, so nothing was done: take a new one (${r.message})`);
    throw new Refused(r.message);
  } finally {
    await ctx.db.tx((q) => ended(q, id, how));
  }
}

/** The service's state before a step: one that cannot be reached did nothing. */
async function reach(ctx: HostApi): Promise<ServiceState> {
  try {
    return await observe(ctx);
  } catch (err) {
    throw new Refused(`the browser cannot be reached, so nothing was done: ${errText(err)}`);
  }
}
async function handed(ctx: HostApi, s: ServiceState): Promise<void> {
  try {
    await sync(ctx, s);
  } catch (err) {
    throw new Refused(`the browser could not be handed to you, so nothing was done: ${errText(err)}`);
  }
}

/** The calling task gives the browser back. */
export async function finish(ctx: HostApi): Promise<{ finished: true }> {
  const task = taskOf(ctx);
  await begin(ctx);
  const freed = await ctx.db.tx(async (q) => {
    const c = await lock(q);
    return c.task === task && Boolean(await hold(q, c, { holder: "free" }));
  });
  if (freed) await settleSoon(ctx);
  return { finished: true };
}

const LEAD: Record<Handoff["kind"], string> = {
  sign_in: "Please sign in for me in the browser.",
  code: "Please enter a code for me in the browser.",
  challenge: "A site wants to see that a person is there. Please answer it for me in the browser.",
  blocked: "A site is blocking the browser. Please have a look.",
  other: "Please do one step for me in the browser.",
};

/** Asks the owner to act in the browser, which is kept for them until they answer, skip it or an hour passes. */
export async function handToOwner(ctx: HostApi, a: { kind: Handoff["kind"]; reason: string }): Promise<{ handed_over: true; next: string }> {
  const task = taskOf(ctx);
  const id = randomUUID();
  await begin(ctx);
  await claim(ctx, task);
  await ctx.db.tx(async (q) => {
    const c = await lock(q);
    if (c.task !== task || c.busy) throw new Refused("the browser changed hands before you could hand it over: try again");
    await ask(q, { id, task, ...a });
    await hold(q, c, { holder: "free" });
  });
  const question = `${LEAD[a.kind]} ${a.reason}\n\nTake control, do that step, then press Done. Skip leaves it out.`;
  const asked = await ctx.host("owner.ask", { key: id, question, page: OWNER_PAGE }).catch((err: unknown) => ({ asked: false as const, why: errText(err) }));
  if (!asked.asked) {
    await ctx.db.tx(async (q) => {
      const c = await lock(q);
      const h = await openHandoff(q);
      if (h?.id !== id) return;
      await settle(q, h, "refused");
      if (c.holder === "free") await hold(q, c, { holder: "agent", task });
    });
    throw new Refused(text(asked.why));
  }
  await reached(ctx.db, id);
  await settleSoon(ctx);
  return { handed_over: true, next: "The owner was asked. End your turn now: you are woken when they are done." };
}

// ---- The owner's page.

/** A question still on its way to the owner has nothing to answer yet. */
const shownTo = (h: Handoff | undefined) => (h?.asked ? h : undefined);
const Shown = (c: Control, open: Handoff | undefined, s: Pick<ServiceState, "browser" | "profile">, h = shownTo(open)) => ({
  generation: c.generation,
  holder: c.holder,
  ...(c.task ?? h?.task ? { taskId: c.task ?? h?.task } : {}),
  ...(h ? { handoffId: h.id, reason: { kind: h.kind, text: h.reason }, expiresAt: h.expires_at.toISOString() } : {}),
  browser: s.browser,
  profile: s.profile,
  ...(c.viewer ? { controllerId: c.viewer } : {}),
  ...(c.holder === "owner" && c.acked !== c.generation ? { taking: true } : {}),
  ...(c.uncertain ? { uncertain: true } : {}),
});

/** What the Browser page shows. `viewer`: the page asking; while it is the one in control, asking keeps it so. */
export async function pageState(ctx: HostApi, viewer?: string) {
  await begin(ctx);
  // A service that does not answer is a browser that is down: the page says so rather than failing.
  const s = await observe(ctx).catch((): Pick<ServiceState, "browser" | "profile"> => ({ browser: "down", profile: "ok" }));
  if (viewer !== undefined) await ctx.db.query("update control set seen_at = now() where holder = 'owner' and viewer = $1", [viewer]);
  return Shown(await read(ctx.db), await openHandoff(ctx.db), s);
}

type Pressed = { applied: true } | { applied: false; why: string };
const CHANGED = "The browser changed since this page last looked.";
/** One press on the page: its change, then where things stand. One that no longer applies changes nothing and says why. */
async function press(ctx: HostApi, viewer: string | undefined, change: (q: Parameters<typeof lock>[0], c: Control, h: Handoff | undefined) => Promise<Pressed>) {
  await begin(ctx);
  await observe(ctx).catch(() => undefined); // ignore: a browser that is down still changes hands on the record, and `settleSoon` tells it later
  const r = await ctx.db.tx(async (q) => change(q, await lock(q), await openHandoff(q)));
  if (r.applied) await settleSoon(ctx);
  return { ...r, state: await pageState(ctx, viewer) };
}

/** The owner takes control: the service stops the agent's step first, and gives input to this viewer only. */
export const take = (ctx: HostApi, a: { generation: number; viewer: string }) =>
  press(ctx, a.viewer, async (q, c) => {
    if (c.holder === "owner" && c.viewer === a.viewer) return { applied: true };
    if (c.generation !== a.generation) return { applied: false, why: CHANGED };
    await hold(q, c, { holder: "owner", viewer: a.viewer });
    return { applied: true };
  });

/** The owner is finished (`done`) or leaves what was asked (`skipped`): the question ends once, and the browser is free. */
export const giveBack = (ctx: HostApi, outcome: "done" | "skipped", a: { generation: number; viewer: string; handoffId?: string | undefined }) =>
  press(ctx, a.viewer, async (q, c, open) => {
    const h = shownTo(open);
    if (c.generation !== a.generation || (a.handoffId !== undefined && h?.id !== a.handoffId)) return { applied: false, why: CHANGED };
    if (c.holder === "owner" && c.viewer !== a.viewer) return { applied: false, why: "Another page is in control. Take control here first." };
    if (!h && c.holder !== "owner") return { applied: false, why: "Nothing is waiting for you in the browser." };
    if (h) await settle(q, h, outcome);
    await hold(q, c, { holder: "free" });
    return { applied: true };
  });

/** Forgets every sign-in: the service stops the browser, deletes its profile and starts a new one. */
export async function forget(ctx: HostApi, a: { generation: number }) {
  await begin(ctx);
  const s = await reach(ctx);
  const c = await read(ctx.db);
  if (c.generation !== a.generation) return { applied: false, why: CHANGED, state: await pageState(ctx) };
  await handed(ctx, s);
  const r = await bridge.reset(ctx, { instanceId: s.instanceId, generation: c.generation, id: ctx.call.effectKey ?? randomUUID() });
  if (!r.ok) return { applied: false, why: r.code === "stale_generation" || r.code === "stale_instance" ? CHANGED : r.message, state: await pageState(ctx) };
  await observe(ctx);
  await settleSoon(ctx);
  return { applied: true, state: await pageState(ctx) };
}

// ---- Events and the clock.

const Events = z.object({ events: z.array(z.unknown()) });
const TaskEvent = z.looseObject({ position: z.string(), kind: z.enum(["task.done", "task.cancelled", "task.assigned", "task.replied"]), taskId: z.string(), at: z.coerce.date() });

/** The task that holds the browser ended or moved on: recorded here, told by the work pass, which also looks at a question answered in words. */
export async function onCore(input: unknown, ctx: HostApi) {
  const owed: { position: string; kind: "emit"; event: string; body: Record<string, never> }[] = [];
  for (const raw of Events.parse(input).events) {
    const e = TaskEvent.safeParse(raw);
    if (!e.success) continue;
    const { kind, taskId, position, at } = e.data;
    const changed = await ctx.db.tx(async (q) => {
      const c = await lock(q);
      const h = await openHandoff(q);
      // What the task took or asked since is not what this event ended.
      const asked = h?.task === taskId && h.created_at <= at ? h : undefined;
      if (kind === "task.replied") return asked !== undefined;
      if (!asked && !(c.task === taskId && c.since <= at)) return false;
      if (asked) await settle(q, asked, "closed");
      if (c.holder !== "owner") await hold(q, c, { holder: "free" });
      return true;
    });
    if (changed) owed.push({ position, kind: "emit", event: DUE, body: {} });
  }
  return owed;
}

/** The work pass: whatever ran out of time ends, then everyone is brought up to date. */
export async function onDue(_input: unknown, ctx: HostApi) {
  await begin(ctx);
  await observe(ctx).catch(() => undefined); // ignore: a browser that is down is found again at the next minute
  const said = await openHandoff(ctx.db);
  const replied = said && (await answered(ctx, said)) ? said.id : undefined;
  await ctx.db.tx(async (q) => {
    const c = await lock(q);
    const h = await openHandoff(q);
    const over = h !== undefined && h.id === replied;
    const gone = (c.holder === "agent" && c.idle && !c.busy) || (c.holder === "owner" && c.unseen);
    // The owner at work on it is not cut off: their hour ends when they give the browser back or leave.
    const late = h && (h.expired || h.unasked) && (c.holder !== "owner" || gone);
    await unheard(q);
    if (h && (over || late)) await settle(q, h, over ? "replied" : h.unasked ? "interrupted" : "expired");
    if (gone || late || (over && c.holder === "free")) await hold(q, c, { holder: "free" });
  });
  await tellTasks(ctx);
  await sync(ctx).catch(() => undefined); // ignore: a browser that is down is told once it is back
  return [];
}
