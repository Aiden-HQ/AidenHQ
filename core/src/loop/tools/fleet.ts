import { z } from "zod";
import { AgentId, CATALOG_SECTIONS, TaskId } from "../../kinds/index.ts";
import { view as memoryView } from "../../memory/index.ts";
import { holds } from "../../policy/index.ts";
import { within } from "../../proc/index.ts";
import { zoneOr } from "../../schedule/index.ts";
import { LIMIT, type Tx } from "../../store/index.ts";
import { agentReview, askConnect, fleetStatus, isAgentReviewCursor, isGrantsCursor, unarmedTaskIds, type AttemptCtx, claimOnce, codeAgentIn, fleetCatalog, connectionGrants, fleetCosts, fleetSummary, runNow, FRESH_MS, myChat, ownerWords, coachDue, linkedAsks, linkedSaid, readLinked, unstampRecheck, ownerCards, ownerRecheck, recheckRows, RecheckSlice, recordReview, reviewHistory } from "../../work/index.ts";
import { error, ok, refOf, stale, type Handlers, infoById, infoByNumber, type SetupGuide, task, answer, isRefusal, refused } from "../core-kit.ts";

// The fleet's tools: its status, cost, catalog and control, and the settler's own tools
// (the cards that reached the owner, the review due list and record, and the owner-task recheck), offered only to the settler.

/** The call still holds its task and its agent is still the enabled settler, checked in the transaction that reads or acts
 * (a module update may take the settler role away after the call was let in). */
async function settlerNow(tx: Tx, a: AttemptCtx): Promise<void> {
  if (!(await holds(tx, refOf(a)))) throw stale();
  const r = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [a.ws, a.agent]);
  if (!r.rowCount) throw stale();
}

/** A module's setup as chat reads it: its ways first, then one way's steps (the step markers `{#id}` dropped, the board links kept). */
function setupText(module: string, g: SetupGuide, way: string | undefined): string {
  const plain = (t: string) => t.replace(/\{#[a-z_]+\} ?/g, "");
  const chosen = way ? g.flows.find((f) => f.id === way) : g.flows.length === 1 ? g.flows[0] : undefined;
  if (way && !chosen) return `error: unknown_way: ${module} has no way ${way.slice(0, 60)}; its ways: ${g.flows.map((f) => f.id).join(", ")}`;
  if (!chosen) return [`${module} can be set up these ways: ask the owner which fits, then read one with query "${module}/<way>".`, ...g.flows.map((f) => `- ${f.id}: ${f.label} (${f.steps.length} steps)`)].join("\n");
  // The steps carry the address to register for the Board's configured address; the setup page shows the one for the address the owner opened it at.
  const returns = g.redirect ? "\nAn address a step names to register is the one for the Board's configured address; the setup page shows the one for the address the owner opened the Board at (a tunnel on localhost differs): tell them to register what the page shows." : "";
  return [
    `${module}, way ${chosen.id} (${chosen.label}). The owner pastes secrets and presses the buttons on the board's setup page #/connections/setup/${module}?flow=${chosen.id}, never in chat.${returns}`,
    ...chosen.steps.map((s, i) => `\nStep ${i + 1}: ${s.title ?? s.id} (${s.kind}${s.secret ? `, pastes ${s.secret}` : ""}${s.kind === "action" ? ", a button the owner presses on the board's setup page" : ""})${s.text ? `\n${plain(s.text)}` : ""}`),
  ].join("\n");
}

// The owner-words gate for running a routine: a run verb in the quote, and no negation in the 3 words before it within
// its clause of the owner's message ("don't run the brief" never asks; "don't forget to run it" does).
const RUN_ASK = /\b(run|start|trigger)\b/gi;
const NEGATION = /\b(don['’]?t|do not|never|no|not|stop|cancel|hold off on|avoid)\b/i;
function asksToRun(text: string, at: number, quote: string): boolean {
  for (const m of quote.matchAll(RUN_ASK)) {
    const clause = text.slice(0, at + m.index).split(/[.,;:!?\n]|\b(?:and|then|but)\b/i).pop() ?? "";
    if (!NEGATION.test(clause.replace(/\b(don['’]?t|do not) (forget|hesitate) to\b/gi, "").trim().split(/\s+/).slice(-3).join(" "))) return true;
  }
  return false;
}
// A fleet read stays whole JSON inside one tool reply: the longest list gives up its last rows (marked `more`) until it fits.
const FLEET_REPLY_MAX = 14_000;
// Module-wait checks run in small batches, like the module DB pools they reach; one hook deadline (10 s) bounds the whole
// probe, and once LIMIT + 1 unarmed rows are found the rest cannot enter the capped list.
const WAITS_BATCH = 8;
const WAITS_BUDGET_MS = 10_000;
// `first`: fields shown first and never cut (the live deploy).
function fitted(v: unknown, first: Record<string, unknown> = {}): string {
  const whole = (lists: unknown) => JSON.stringify(typeof lists === "object" && lists !== null ? { ...first, ...lists } : lists);
  let text = whole(v);
  const lists = z.record(z.string(), z.object({ items: z.array(z.unknown()), more: z.boolean() }).passthrough()).safeParse(v);
  if (!lists.success) return text;
  const out = lists.data;
  while (text.length > FLEET_REPLY_MAX) {
    const longest = Object.values(out).reduce((a, b) => (b.items.length > a.items.length ? b : a));
    if (!longest.items.length) break;
    longest.items.pop();
    longest.more = true;
    text = whole(out);
  }
  return text;
}

// Search the values a person can see, never JSON property names such as `internal` that every row carries.
function valuesText(value: unknown): string {
  if (Array.isArray(value)) return value.map(valuesText).join(" ");
  if (value !== null && typeof value === "object") return Object.values(value).map(valuesText).join(" ");
  return value == null ? "" : String(value);
}

export const FLEET_HANDLERS = {
  fleet_status: async ({ e, a, store, ws, name }, p) => {
    if (p.cursor !== undefined && p.agent === undefined) return error("bad_args", "cursor pages one agent's runs and traces: pass its `agent` key too");
    if (p.cursor !== undefined && !isAgentReviewCursor(p.cursor)) return error("bad_cursor", "cursor is not one from an agent review's `next_cursor`: pass it back unchanged");
    // The read checks the attempt still holds its task and its agent is still the settler when it is taken, and a replay
    // returns the journaled answer of that same check.
    const fleetRead = async (tx: Tx, unarmed?: { checked?: readonly TaskId[]; armed?: readonly TaskId[]; after?: number }) => {
      if (!(await holds(tx, refOf(a)))) throw stale();
      if (p.agent === undefined) return { status: await fleetStatus(tx, ws, e.now(), p.owner_after, { ...(e.fleet ? { gate: e.fleet } : {}), ...(unarmed ? { unarmed } : {}) }) };
      const settler = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, a.agent]);
      if (!settler.rowCount) return { refused: true };
      const memory = (id: string) => memoryView(tx, ws, AgentId.parse(id), e.now());
      const agent = p.cursor === undefined
        ? await agentReview(tx, ws, p.agent, { memory, from: p.from ?? 0, rules_from: p.rules_from ?? 0, now: e.now() })
        : await agentReview(tx, ws, p.agent, { memory, cursor: p.cursor, now: e.now() });
      return { agent: agent ?? null };
    };
    // The fleet read carries the live deploy: the updater's answer, read in the same journaled step.
    const waits = e.waits;
    const out = await a.step(name, async () => {
      const deploy = p.agent === undefined && e.deploy ? await e.deploy().catch((err: unknown) => `unreadable: ${err instanceof Error ? err.message.slice(0, 200) : "the updater did not answer"}`) : null;
      const read = async () => {
        if (p.agent !== undefined) return store.tx((tx) => fleetRead(tx));
        if (!waits) {
          // No module host to ask: every candidate is checked, and the cursor still pages past the 20-row cap.
          const r = await store.tx((tx) => fleetRead(tx, p.unarmed_after !== undefined ? { after: p.unarmed_after } : undefined));
          if ("status" in r && r.status.unarmed.more) {
            const tail = r.status.unarmed.items.at(-1);
            if (tail) r.status.unarmed.after = tail.number;
          }
          return r;
        }
        // The module-wait question is worker IPC: read the ordered candidates in one transaction and ask outside any in bounded
        // batches, each capped by what is left of the whole-probe budget; the read's SQL keeps only checked ids minus the armed.
        const candidates = await store.tx(async (tx) => {
          if (!(await holds(tx, refOf(a)))) throw stale();
          return unarmedTaskIds(tx, ws, p.unarmed_after);
        });
        const checked: TaskId[] = [];
        const armed: TaskId[] = [];
        let found = 0;
        let next = 0;
        let last: number | undefined;
        const deadline = Date.now() + WAITS_BUDGET_MS;
        for (;;) {
          while (next < candidates.length && found <= LIMIT) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const batch = candidates.slice(next, next + WAITS_BATCH);
            next += batch.length;
            // A check still running when the remaining budget ends is unanswered: a module that cannot answer counts as holding the wait.
            const results = await Promise.all(batch.map(async (c) => ({ ...c, armed: await within(waits(c.task).catch(() => true), remaining, () => true) })));
            for (const r of results) {
              checked.push(r.task);
              last = r.number;
              if (r.armed) armed.push(r.task);
              else found++;
            }
          }
          const r = await store.tx((tx) => fleetRead(tx, { checked, armed }));
          if (!("status" in r)) return r;
          if (r.status.unarmed.more) {
            // The list was cut at 20 rows: read on after the last row shown (any row read past it is checked again next time).
            const tail = r.status.unarmed.items.at(-1);
            if (tail) r.status.unarmed.after = tail.number;
            return r;
          }
          if (next >= candidates.length) return r;
          if (Date.now() >= deadline) {
            // Unchecked candidates are not shown as unarmed; `more` marks the list incomplete and `after` resumes past the last one read.
            r.status.unarmed.more = true;
            if (last !== undefined) r.status.unarmed.after = last;
            return r;
          }
          // A checked row can close or become armed while hooks run: refill from the next candidates if the list did not fill.
          found = r.status.unarmed.items.length;
        }
      };
      const r = await read();
      return "status" in r ? { ...r, deploy } : r;
    });
    const r = z.object({ refused: z.literal(true).optional(), status: z.unknown().optional(), agent: z.unknown().optional(), deploy: z.unknown().optional() }).parse(out);
    if (r.refused) return error("not_the_settler", "only the fleet's settler reviews one agent");
    if (p.agent !== undefined && r.agent === null) return error("unknown_agent", `no agent with key ${p.agent.slice(0, 60)}; core__team lists them, and fleet_status with no arguments reads the whole fleet`);
    return ok(p.agent === undefined ? fitted(r.status, { deploy: r.deploy ?? "not known: this install has no updater" }) : fitted(r.agent));
  },
  fleet_costs: task(async ({ e, ws, read }, p) => {
    if (p.summary) return ok(JSON.stringify(await read((tx) => fleetSummary(tx, ws, e.now(), zoneOr(e.facts().timezone)))));
    const rows = await read((tx) => fleetCosts(tx, ws, e.now(), p.days ?? 7));
    return ok(JSON.stringify(rows));
  }),
  fleet_catalog: task(async ({ e, a, ws, name, read }, p) => {
    if (p.after !== undefined && p.section !== "grants") return error("bad_args", "after pages one connection's grants: pass section \"grants\" and its query");
    if (p.section === "setup") {
      const [module = "", way] = (p.query ?? "").trim().split("/");
      if (!module) return error("need_module", "name the module in `query`: \"google\", or \"google/create\" for one way's steps");
      // Journaled like every read here: a resumed attempt sees the guide its model turn saw.
      const port = e.setupGuide;
      const guide = port ? await a.step(name, () => port(module)) : undefined;
      return guide ? ok(setupText(module, guide, way)) : error("unknown_module", `no module ${module.slice(0, 60)} with setup steps`);
    }
    if (p.section === "grants") {
      const connection = (p.query ?? "").trim();
      if (!connection) return error("need_connection", "name the connection in `query` (a name from section \"connections\"): the answer lists the agents holding its tools");
      if (p.after !== undefined && !isGrantsCursor(p.after)) return error("bad_cursor", "after is not one from a grants answer's `next`: pass it back unchanged");
      const who = await read((tx) => connectionGrants(tx, ws, connection, p.after === undefined ? {} : { after: p.after }));
      return "unknown" in who ? error("unknown_connection", `no connection ${connection.slice(0, 60)}; the connections are ${who.unknown.join(", ")}`) : ok(JSON.stringify(who));
    }
    const all = await read((tx) => fleetCatalog(tx, ws));
    const q = p.query?.toLowerCase();
    const keep = (rows: unknown[]) => (q ? rows.filter((r) => valuesText(r).toLowerCase().includes(q)) : rows);
    const sections = p.section ? [p.section] : CATALOG_SECTIONS;
    const catalog = z.record(z.string(), z.array(z.unknown())).parse(all);
    // The agent that takes code work (the setting `code_agent`), for an agent that delegates code to say whom to give it to.
    const codeAgent = p.section ? {} : { code_agent: await read((tx) => codeAgentIn(tx, ws)) };
    return ok(JSON.stringify({ ...codeAgent, ...Object.fromEntries(sections.map((s) => [s, keep(catalog[s] ?? [])])) }));
  }),
  fleet_control: task(async ({ a, ws, name, read, act }, p) => {
    return answer(
      act(async (w, by) => {
        const { rows: found } = await w.tx.query(
          "select id, key, task_template->>'title' as title from core.schedules where workspace_id = $1 and (key = $2 or id::text = $2 or lower(task_template->>'title') like '%' || lower($2) || '%') order by key limit 2",
          [ws, p.routine],
        );
        if (found.length !== 1) return refused("unknown_routine", found.length ? `more than one repeating task matches ${p.routine.slice(0, 60)}: name its key` : `no routine ${p.routine.slice(0, 60)}; fleet_catalog lists them`);
        const schedule = String(found[0]?.id);
        // The owner's exact words, in their own fresh message here, naming the routine as they did: an agent never runs one on
        // its own say-so, and one message runs it once.
        if (!p.quote.toLowerCase().includes(p.routine.toLowerCase())) return refused("not_named", "`quote` must name the repeating task as the owner did (`routine` is their words for it)");
        // The words ask for a run: a mention, or a refusal ("don't run the brief today"), never starts one.
        if (p.quote.trim().length < 12) return refused("not_quoted", "`quote` must be the owner's exact words (at least 12 characters)");
        if (!/\b(run|start|trigger)\b/i.test(p.quote)) return refused("not_a_request", "the owner's words must ask for it (run, start, trigger)");
        const on = [a.task, ...(await myChat(w.tx, ws, a.agent))];
        const { rows } = await w.tx.query("select id from core.comments where workspace_id = $1 and task_id = any($2::uuid[]) and kind = 'comment' and authority = 'owner' and at > $3 and position($4 in body) > 0 order by at desc", [
          ws,
          on,
          new Date(w.now().getTime() - FRESH_MS),
          p.quote,
        ]);
        let quoted: string | undefined;
        for (const r of rows) {
          const words = await ownerWords(w, String(r.id), on, true);
          if (isRefusal(words)) continue;
          // The quote read in its place: "don't run the daily brief now" never authorizes "run the daily brief now".
          const at = words.body.indexOf(p.quote);
          if (at >= 0 && asksToRun(words.body.toLowerCase(), at, p.quote.toLowerCase())) {
            quoted = String(r.id);
            break;
          }
        }
        if (!quoted) return refused("not_quoted", "`quote` must be the owner's exact words asking for it, from their own message here in the last 2 hours");
        const once = `fleet_control:${quoted}:${schedule}`;
        if (!(await claimOnce(w, once, by.effect.item, "fleet_control"))) return refused("already", "that message already ran this repeating task");
        const run = await runNow(w, schedule, { request: by.effect.key, by: by.actor });
        if (!run) return refused("unknown_routine", "that repeating task is gone");
        if (isRefusal(run)) {
          // Nothing ran, so the same message may ask again once it can.
          await w.tx.query("delete from core.effects where workspace_id = $1 and effect_key = $2", [ws, once]);
          return run;
        }
        const n = await infoById(w.tx, ws, run);
        return { text: `${String(found[0]?.title)} runs now as task #${n?.number ?? "?"}` };
      }),
    );
  }),
  fleet_owner_cards: async ({ a, ws, read }, p) => ok(JSON.stringify(await read(async (tx) => (await settlerNow(tx, a), ownerCards(tx, ws, p.after, p.limit ?? 20))))),
  coach_due: async ({ e, a, ws, read }, p) =>
    ok(JSON.stringify(await read(async (tx) => (await settlerNow(tx, a), p.history ? reviewHistory(tx, ws, a.agent, e.now(), p.before ? new Date(p.before) : undefined) : coachDue(tx, ws, a.agent, e.now()))))),
  coach_record: async ({ a, name }, p) => {
    const r = z
      .union([z.object({ recorded: z.literal(true), agent_key: z.string(), outcome: z.string() }), z.object({ refused: z.string() })])
      .parse(
        await a.act(name, async (w) => {
          await settlerNow(w.tx, a);
          return recordReview(w.tx, a.ws, { agent: a.agent, attempt: a.attempt }, { agent_key: p.agent_key, outcome: p.outcome, findings: p.findings, filed: p.filed ?? [], window_from: p.window_from, window_to: p.window_to, note: p.note });
        }),
      );
    return "refused" in r ? error("not_recorded", r.refused) : ok(JSON.stringify(r));
  },
  // The stamps and the slice commit with the step's answer in one transaction, so a replay returns the same slice; the linked
  // items are read after it (live, off the transaction) under one deadline: a source that cannot answer leaves them unstated.
  connect_request: async ({ e, a, name }, p) => {
    const signins = e.connects;
    if (!e.chat || !signins) return error("not_in_chat", "a Connect card is shown only in the owner's chat: name Connections on the board instead");
    if (!p.access && !p.connection) return error("bad_args", 'say what is needed: `access` (such as "mail") or `connection`');
    const offers = signins.offers().filter((o) => (!p.connection || o.connection === p.connection) && (!p.access || o.access?.[p.access]));
    if (!offers.length) return error("no_signin", `no sign-in here serves ${p.connection ?? p.access}: tell the owner to add it on Connections`);
    const asks = offers.map((o) => ({ connection: o.connection, label: (p.access ? o.access?.[p.access]?.label : undefined) ?? o.label, ...(p.access ? { access: p.access } : {}), ...(p.account ? { account: p.account } : {}) }));
    const got = z.object({ held: z.object({ connection: z.string(), label: z.string() }).optional() }).parse(await a.act(name, async (w) => ({ held: await askConnect(w, signins, a.task, asks, { item: a.item }) })));
    return ok(got.held
      ? `${got.held.label} (${got.held.connection}) is already connected: carry on now.`
      : `A Connect card for ${asks.map((x) => x.label).join(" or ")} is shown under your reply. Say in one line why you need it, then end your turn: you are woken once it is connected. Outside the board chat, tell the owner to open the board's chat.`);
  },

  owner_tasks_recheck: async ({ e, a, name, store, ws }) => {
    const slice = RecheckSlice.parse(
      await a.act(name, async (w) => {
        await settlerNow(w.tx, a);
        return ownerRecheck(w.tx, a.ws, e.now());
      }),
    );
    // The read is a journaled step of its own: a replay returns what the source said and never asks it again.
    const asks = linkedAsks(slice);
    const read = e.linkedState && asks.length ? await a.step(`${name}:linked`, () => readLinked(e.linkedState!, asks)) : undefined;
    const said = linkedSaid(read);
    // A task the source did not get to (its deadline, or the source did not answer) was not checked: it stays due for the next run.
    // Only this slice's own stamp is undone, so a later check of the task stands.
    const unchecked = said.unavailable ? asks.map((t) => t.task) : [...said.skipped.keys()];
    if (unchecked.length) await a.act(`${name}:retry`, (w) => unstampRecheck(w.tx, a.ws, unchecked, slice.stamped_at));
    // A decisive hint (the ask's own item merged, closed unmerged, or reviewed by the owner after the ask) closes the task here, in code, when the task is
    // still open and untouched since the slice; a run scoped without `task_close` closes nothing. The model reads the rest.
    const rows = recheckRows(slice, said);
    const mayClose = e.scope === null || e.scope.includes("core.task_close");
    const tasks = [];
    for (const t of rows.tasks) {
      const verdict = "close" in t ? "done" : "cancel" in t ? "cancelled" : undefined;
      const info = verdict && mayClose ? await store.tx((tx) => infoByNumber(tx, ws, t.task)) : undefined;
      if (!verdict || !info) { tasks.push(t); continue; }
      // Closed only when still open and untouched since the slice, checked under the task lock; `closed` says what happened.
      const closed = await a.close(`${name}:close:${t.task}`, info.id, verdict, "close" in t ? t.close : t.cancel, new Date(slice.stamped_at));
      tasks.push(closed ? { ...t, closed: verdict } : t);
    }
    return ok(JSON.stringify({ ...rows, tasks }));
  },
} satisfies Partial<Handlers>;

