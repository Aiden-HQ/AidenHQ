// Ship's worker: its tools, its push-gate answer, and its subscribers. A delivery is one event handled once, by its position
// (`deliveries`): the rows it changes and the effects it owes commit together, so a re-delivery returns exactly what the first did.
import { defineModule, deliverEach, deliverOnce, EVENT_BUDGET_MS, isPassCut, passRead, passRoom, RetryAt, z, type HostApi } from "@aidenhq/core-sdk";
import { DUE_PRS, onTick, passTx } from "./duties.ts";
import { reportHealth } from "./health.ts";
import { onGithub, onState, onTask, storedEffects, type Effect, type Query } from "./intake.ts";
import page from "./page.html" with { type: "text" };
import { readConfig, type Cfg } from "./settings.ts";
import { checkArgs, shipTools, validateSettings } from "./tools.ts";
import { onOutcome } from "./work.ts";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const REPO = { type: "string", description: "owner/name or the repository's GitHub address, or `defaults` for the entry every repo without its own takes" };

const DECLARED = {
  ship: {
    ship_config: { description: "What Ship is set to: the raw setting, its problems, the presets, the fleet repos it works without an entry, whether it is paused, and each listed repo's effective settings.", input_schema: obj({}) },
    ship_status: { description: "Ship's status: whether it is paused, each listed repo's headline settings ({ repo, removable, preset, enabled, handoff, by_tier, unwatched, settings, own, inherits, over }), the defaults' and the PRs on hold, stopped, or whose merge GitHub refuses, with their reasons ({ repo? } narrows to one repo). The Ship page reads it.", input_schema: obj({ repo: { type: "string" } }) },
    ship_propose: {
      description: "The owner's Ship page proposes its pending edits, for the Board's Save to apply (nothing is saved here): the same arguments as ship_configure, or {} to put the draft down. No agent is granted it.",
      input_schema: obj({ repo: REPO, change: {}, paused: { type: "boolean" }, add: { type: "boolean" }, remove: { type: "boolean" }, edits: { type: "object", description: "{ repos?: { <repo>: change }, paused? }" } }),
    },
    ship_configure: {
      description:
        "Change Ship's settings in one reviewed settings change: { repo: owner/name or `defaults`, change } where change is a preset name (cautious | full), a map of the fields to change (reset: [field, caps.<cap>, by_tier.<tier>.approve or by_tier.<tier>.merge or unwatched.merge to drop back to the preset], enabled, preset, handoff, rebase, generated { globs, command } or { globs, ci: the file in .github/workflows of the workflow that regenerates these paths }, fix, protected, caps { wakes_per_head, ci_rounds, rounds: null = unlimited }, by_tier, unwatched, stop_label, ignore_authors [GitHub logins of automation accounts whose comments are never requests; adding one is the owner's], dependabot: off | failing | all (turning on either is the owner's), quiet_pr_days: days or null (turning it on is the owner's)) or null to drop the entry; and/or { paused: true | false } for the kill switch (its own setting, so it works whatever state the repo entries are in); { edits: { repos: { <repo>: change, ... }, paused? } } applies several together (the Ship page's pending edits); or { repo, add: true } (the owner's: gives a new repo its Ship entry), or { repo, remove: true } (the owner's: drops the repo's entry, nothing else; a fleet repo stays covered). Refused whole when the result wouldn't validate. A change that loosens anything (more handoff, a higher or removed cap, a tier's approve or merge raised, a wider fix, a narrower protected list, a new ignore_authors login, a repo added, clearing paused) is the owner's own save on the Ship page.",
      input_schema: obj({ repo: REPO, change: {}, paused: { type: "boolean" }, add: { type: "boolean" }, remove: { type: "boolean" }, edits: { type: "object", description: "{ repos?: { <repo>: change }, paused? }" }, settings: { type: "object", description: "set by Ship's check" }, base: { type: "object", description: "set by Ship's check" } }),
    },
  },
};

export default defineModule({
  tools: { ship: shipTools },
  hooks: { tools: () => DECLARED, args: checkArgs, validate: validateSettings },
  ops: {
    // `page:ship`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "ship") throw new Error(`ship has no page ${rest}`);
      return { contents: [{ uri: "ui://ship/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    // `subscriber:ship.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("ship.") ? rest.slice("ship.".length) : rest, input, ctx),
    // The push gate's question (`codehost:facts`, kernel-routed to every module providing publish_facts): the adoption on
    // this branch as the code host's Ship type, or nothing when Ship does not hold it.
    "codehost": async (rest, input, ctx) => {
      if (rest !== "facts") throw new Error(`ship has no op codehost:${rest}`);
      const q = z.object({ repo: z.string(), branch: z.string(), task: z.string().optional(), open: z.array(z.object({ number: z.number(), repo: z.string() })).default([]), markers: z.array(z.string()).default([]) }).parse(input);
      const r = (await ctx.db.query("select number, generation, head, head_ref, state, needs_handoff, task, fork, head_repo, can_modify from adoptions where repo = $1 and head_ref = $2 and state <> 'closed'", [q.repo.toLowerCase(), q.branch])).rows[0];
      if (!r) return {};
      // The push lands on every open PR of the branch: Ship vouches only when its adoption is the only one.
      if (q.open.some((p) => p.number !== Number(r.number) || p.repo.toLowerCase() !== q.repo.toLowerCase())) return {};
      // The kill switch stops pushes too, read live: work filed before the pause doesn't land while it holds.
      const paused = z.object({ ship_paused: z.object({ value: z.unknown() }).optional() }).parse(await ctx.host("settings.read", { keys: ["ship_paused"] })).ship_paused?.value === true;
      // Ship refuses every push only for what is sticky: no task named, the kill switch, a draft or the stop label, or a fork's PR that
      // needs a fresh hand-off. Whatever else the PR waits on is derived each round, and a push of the tasks below is how it moves on.
      const hold = !q.task ? { kind: "no-task", reason: "the push names no task" } : paused ? { kind: "paused", reason: "Ship is paused" } : r.state === "stopped" ? { kind: "stopped", reason: "a draft or the stop label" } : r.needs_handoff ? { kind: "fork", reason: String(r.needs_handoff) } : undefined;
      // Ship owns an active adoption once it has asked a fix: the tasks it filed that are still at work push, whatever hand-off
      // asked them (a re-hand-off bumps the generation while an earlier fix may still change this branch). With no fix at work the
      // opener's task pushes, and a row without a task names no task that could push, so it never takes the opener's push away.
      // A fix filed moments ago can reach its first push before its `task.created` event links it: the task's own marker links it now.
      if (q.task) await ctx.db.query("update fixes set task = $2 where marker = any($1) and task is null and run <> 'ended'", [q.markers, q.task]);
      const filedRows = (await ctx.db.query("select task from fixes where repo = $1 and number = $2 and task is not null and run <> 'ended'", [q.repo.toLowerCase(), r.number])).rows;
      const fixes = [...new Set(filedRows.map((x) => String(x.task)))];
      const filed = typeof r.task === "string" && !fixes.length ? [r.task] : fixes;
      return { ship: { ...(q.task ? { task: q.task } : {}), filedOn: filed, number: Number(r.number), generation: Number(r.generation), expected: String(r.head), head: String(r.head), headRef: String(r.head_ref), ...(r.fork === true ? { headRepo: typeof r.head_repo === "string" ? r.head_repo : null, canModify: r.can_modify === true } : {}), branch: q.branch, current: Number(r.generation), ...(hold ? { hold } : {}) } };
    },
  },
});

/** Ship's own `ship.due` when the work pass has something to do now (an intent, a PR an event made due). The event path reads
 *  no settings: the work pass applies pause and enabled before acting. */
async function wake(q: Query, position: string | undefined): Promise<Effect[]> {
  if (!position) return [];
  const { rows } = await q(`select 1 from ${DUE_PRS} limit 1`);
  return rows.length ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}
const DUE = "ship.due";

/** One subscriber delivery: the event handlers (intake.ts), and on Ship's own subscription the work pass (the tick, `ship.due`) and
 *  the outcomes of its named writes. */
export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  const raw = z.object({ events: z.array(z.unknown()) }).safeParse(input);
  const events = (raw.success ? raw.data.events : []).flatMap((v) => {
    const p = z.object({ position: z.string(), kind: z.string().optional() }).loose().safeParse(v);
    return p.success ? [{ position: p.data.position, kind: p.data.kind, raw: v }] : [];
  });
  const last = events.at(-1)?.position;
  // The event handlers are database work only, one transaction an event under the event budget. A delivery stored before they
  // were may hold calls: an event delivery returns none.
  const noCalls = (effects: unknown) => storedEffects(effects).filter((x) => x.kind !== "call");
  if (handler === "on_state") {
    await deliverEach(ctx, events, noCalls, async (e, tx) => {
      await onState(tx.query, e.raw);
      return [];
    });
    return wake(ctx.db.query, last);
  }
  if (handler === "on_github" || handler === "on_task") {
    const out = await deliverEach(ctx, events, noCalls, (e, tx) => (handler === "on_github" ? onGithub(tx.query, e.raw) : onTask(tx.query, e.raw)));
    return [...out, ...(await wake(ctx.db.query, last))];
  }
  if (handler !== "on_ship") throw new Error(`ship has no subscriber ${handler}`);
  const cfg = await readConfig(ctx);
  // A replay returns what the first delivery owed, except Ship's own writes once it is paused: the kill switch holds them.
  const stored = (effects: unknown) => storedEffects(effects).filter((x) => !(cfg.paused && x.kind === "call"));
  // The work pass (the tick, `ship.due`) and the outcomes riding its subscription. A pass runs each PR in its own transaction
  // (`duePrs`); an outcome is one transaction of its own. Each work delivery then tells Ship's health (health.ts).
  try {
    return await work(ctx, events, cfg, stored, last);
  } finally {
    if (passRoom(ctx)) await passRead(ctx, "reporting ship's health", () => reportHealth(ctx, cfg)).catch(() => undefined);
  }
}

async function work(ctx: HostApi, events: { position: string; kind: string | undefined; raw: unknown }[], cfg: Cfg, stored: (effects: unknown) => Effect[], last: string | undefined): Promise<Effect[]> {
  const out: Effect[] = [];
  let outcome = false;
  let dueAsked = false;
  let fresh = 0;
  const batchStarted = performance.now();
  // A stalled receipt read must not spend the time the pass keeps to answer: an outcome's read always keeps the reserve and
  // defers when there is no room; a work event still checks its stored answer with no room, so one short call can return what
  // it reached.
  const readPrior = async (position: string, keepReserve = false) => {
    const read = () => ctx.db.query("select effects from deliveries where position = $1", [position]);
    const query = keepReserve || passRoom(ctx) ? passRead(ctx, "reading ship's delivery receipt", read) : read();
    return query.then(
      (r) => r.rows[0],
      (err: unknown) => {
        if (isPassCut(err)) throw new RetryAt("ship: the pass ran out of room reading its receipt: it runs again shortly", Date.now() + 1_000);
        throw err;
      },
    );
  };
  for (const e of events) {
    // Between events: once a fresh event was handled, the batch's own budget and the delivery's reserve decide whether the next
    // starts here or in the next call. A replayed receipt is not work, so it neither spends the budget nor hands the rest back.
    if (fresh > 0 && (performance.now() - batchStarted >= EVENT_BUDGET_MS || !passRoom(ctx))) {
      throw new RetryAt(`ship: the batch's budget is used up at ${e.position}: the rest runs in the next call`, Date.now());
    }
    if (e.kind === "call.outcome") {
      outcome = true;
      const prior = await readPrior(e.position, true);
      if (prior) {
        out.push(...stored(prior.effects));
      } else {
        try {
          out.push(...(await passTx(ctx, "recording a ship outcome", (q) => deliverOnce(q, e.position, stored, () => onOutcome(q, e.raw)))));
          fresh++;
        } catch (err) {
          if (isPassCut(err)) throw new RetryAt("ship: the pass ran out of room recording an outcome: it runs again shortly", Date.now() + 1_000);
          throw err;
        }
      }
    } else {
      const prior = await readPrior(e.position);
      const pass = prior ? { effects: stored(prior.effects), more: false, failed: false } : await onTick(ctx, e.raw, cfg, e.kind === DUE, out.length);
      const mine = pass.effects;
      // A full page asks for the next pass directly, unless something in it failed (the tick then tries again, so a failing read never loops).
      if (pass.more && !pass.failed && !dueAsked) {
        mine.push({ position: e.position, kind: "emit", event: DUE, body: {} });
        dueAsked = true;
      }
      if (!prior) {
        try {
          await passTx(ctx, "storing ship's pass answer", (q) => q("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [e.position, JSON.stringify(mine)]), { reserve: 1_000 });
        } catch (err) {
          if (isPassCut(err)) throw new RetryAt("ship: the pass ran out of room storing its answer: it runs again shortly", Date.now() + 1_000);
          throw err;
        }
        fresh++;
      }
      out.push(...mine);
    }
  }
  // An outcome that made a PR due asks for a pass too.
  return outcome
    ? [...out, ...(await passRead(ctx, "checking due pull requests", () => wake(ctx.db.query, last)).catch((err: unknown) => {
      if (isPassCut(err)) return [];
      throw err;
    }))]
    : out;
}
