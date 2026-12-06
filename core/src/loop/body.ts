import { z } from "zod";
import { append } from "../events/index.ts";
import { WriteId } from "../kinds/index.ts";
import { AgentModels, ModelError, modelCall, Turn, type Models, type TurnRequest } from "../models/index.ts";
import { releaseUnstarted, scopeOf, stampGeneration, TASK_USD } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody, AttemptCtx } from "../work/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { ACK, CONTINUE, CONTINUE_TRIES, deferred, PROMISE } from "./chat.ts";
import { contextStep, readContext, type ContextDeps } from "./context.ts";
import { MAX_MODEL_CALLS, next, type LoopState } from "./decide.ts";
import { cap, fence } from "./fence.ts";
import { parse, type ParseTurn } from "./parse.ts";
import type { Item, ToolView } from "./render.ts";
import type { StreamBus } from "./stream.ts";
import { runCore, sideCall, type BilledCall, type Status, type ToolEnv } from "./tools.ts";

// The loop body: the work item's persisted context, then model turns and their tool calls until a final. Every model
// call is a step (`m<i>`, `fix<k>`), every tool call too (`t<i>.<j>`), so a rerun replays them and buys nothing twice;
// the reply, the requester's notice and the own-task close are committed by `finish`. [R:core.loop-steps]

export const TOOL_RESULT_MAX = 16_000;
export const PAUSE_MS = 5 * 60_000;

type BodyDeps = ContextDeps & {
  store: Store;
  models: Models;
  billedCall: BilledCall;
  stream: StreamBus;
  heartbeatMs: number;
  ackAfterMs: number;
  pauseMs?: number;
  maxModelCalls?: number;
};

const AgentRow = z.object({ chat_task: z.string().nullable(), models: z.unknown(), skills: z.array(z.string()), standing: z.boolean() });
const DecisionMade = z.object({ kind: z.literal("decision.made"), write: WriteId, decision: z.literal("approve") });
const user = (content: string): Item => ({ role: "user", content });

/** The UTC instant the owner's day began: a standing task's spend is capped per owner-day. */
export function startOfDay(now: Date, timeZone: string): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(parts["year"] ?? 0, (parts["month"] ?? 1) - 1, parts["day"] ?? 1, parts["hour"] ?? 0, parts["minute"] ?? 0, parts["second"] ?? 0);
  const offset = wall - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(parts["year"] ?? 0, (parts["month"] ?? 1) - 1, parts["day"] ?? 1) - offset);
}

/** A tool's result as the model reads it: capped, fenced when the tool's output is untrusted, errors typed. */
export function resultText(r: ToolResult, tool: Pick<ToolView, "connection" | "tool" | "fenced">): string {
  switch (r.kind) {
    case "ok": {
      const text = cap(typeof r.result === "string" ? r.result : JSON.stringify(r.result ?? null), TOOL_RESULT_MAX);
      return tool.fenced ? fence(text, `${tool.connection}.${tool.tool}`) : text;
    }
    case "refused":
      return `error: ${r.code}: ${r.why}`;
    case "failed":
      return `error: ${cap(r.error, 2_000)}`;
    case "unknown":
      return "error: delivery_unknown: the vendor may or may not have acted; it is not retried";
    default: {
      const never: never = r;
      return never;
    }
  }
}

// Keeps the run's lease while a long call runs: the engine fails a run whose lease lapses.
async function beating<T>(a: AttemptCtx, every: number, log: BodyDeps["log"], fn: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => void a.heartbeat().catch((e: unknown) => log("loop: heartbeat failed", { error: String(e) })), every);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

export function createBody(d: BodyDeps): AttemptBody {
  const { store, models } = d;
  return async (a) => {
    const row = AgentRow.parse(
      (
        await store.tx((tx) =>
          tx.query(
            `select g.chat_task, g.models, g.skills, (coalesce(g.chat_task = $3::uuid, false) or exists (select 1 from core.subscriptions s where s.workspace_id = $1 and s.task_id = $3)) as standing
             from core.agents g where g.workspace_id = $1 and g.id = $2`,
            [a.ws, a.agent, a.task],
          ),
        )
      ).rows[0],
    );
    // A stalled-work check whose task has closed has nothing to say: it ends without a model call.
    const settled = await store.tx((tx) =>
      tx.query(
        `select 1 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id::text = substr(m.marker, 7)
         where m.workspace_id = $1 and m.task_id = $2 and m.marker like 'check:%' and t.status in ('done', 'cancelled')`,
        [a.ws, a.task],
      ),
    );
    if (settled.rowCount) return { close: "done" };
    const chat = row.chat_task === a.task;
    const standing = row.standing === true;
    const scope = await store.tx((tx) => scopeOf(tx, a.ws, a.item));
    const taskSince = standing ? startOfDay(d.now(), d.facts().timezone) : undefined;
    const ack = chat ? setTimeout(() => void a.notice("ack", ACK).catch((e: unknown) => d.log("loop: acknowledgement not posted", { error: String(e) })), d.ackAfterMs) : undefined;
    try {
      await contextStep(a, store, d);
      const ctx = await store.tx((tx) => readContext(tx, a));
      const input: Item[] = [...ctx.input];

      // A self-task holding a write the owner approved sends that same write, then reports the outcome.
      for (const n of a.inputs) {
        const made = DecisionMade.safeParse(n.body);
        if (!made.success) continue;
        const r = await a.tool(`resume:${made.data.write}`, { resume: made.data.write });
        input.push(user(`The owner approved the held write ${made.data.write}. Its result:\n${fence(resultText(r, { connection: "write", tool: "result", fenced: false }), "write result")}`));
      }

      const pick = models.resolveAgent(AgentModels.parse(row.models ?? {}), chat ? "chat" : "default");
      const offered = ctx.tools;
      const schemas = offered.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      const env: ToolEnv = {
        a,
        store,
        models,
        prompts: d.prompts,
        skills: d.skills,
        billedCall: d.billedCall,
        facts: d.facts,
        now: d.now,
        agentSkills: row.skills,
        chat,
        standing,
        scope,
        ...(taskSince ? { taskSince } : {}),
        counters: { advice: 0, created: 0 },
      };

      const call = async (label: string): Promise<ParseTurn> => {
        const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions: ctx.instructions, input, tools: schemas, affinity: a.agent, maxOutput: 0 };
        for (let n = 1; ; n++) {
          try {
            const est = models.estimateUsd(req, TASK_USD);
            return await beating(a, d.heartbeatMs, d.log, () =>
              a.model(label, {
                schema: Turn,
                estimateUsd: est.usd,
                ...(taskSince ? { taskSince } : {}),
                call: modelCall(models, { ...req, input: [...input], maxOutput: est.maxOutput }, {
                  stamp: (id, gen) => store.tx((tx) => stampGeneration(tx, a.ws, id, gen)),
                  release: (id) => store.tx((tx) => releaseUnstarted(tx, a.ws, id)),
                  onText: (delta) => d.stream.publish(a, delta),
                }),
              }),
            );
          } catch (e) {
            if (!(e instanceof ModelError) || (e.kind !== "quota" && e.kind !== "auth")) throw e;
            // A plan or key limit: the owner hears once an hour per kind, and this same call runs again in 5 minutes.
            const hour = d.now().toISOString().slice(0, 13);
            await store.tx((tx) =>
              append(tx, a.ws, {
                source: "core",
                sourceId: `quota:${e.kind}:${hour}`,
                kind: "notice.owner",
                actor: { kind: "agent", agent: a.agent, attempt: a.attempt },
                taskId: a.task,
                body: { kind: "model_paused", reason: e.kind, text: `Model calls are paused (${e.message.slice(0, 300)}). Runs pick up again by themselves every 5 minutes.` },
              }),
            );
            await a.sleepUntil(`pause:${label}:${n}`, new Date(d.now().getTime() + (d.pauseMs ?? PAUSE_MS)));
          }
        }
      };

      const state: LoopState = { modelCalls: 0, malformedInARow: 0, maxModelCalls: d.maxModelCalls ?? MAX_MODEL_CALLS };
      let close: Status | undefined;
      let m = 0;
      let fixes = 0;
      let judged = 0;
      let label = `m${++m}`;
      for (;;) {
        const turn = await call(label);
        state.modelCalls++;
        const action = next(state, parse(turn, offered));
        switch (action.kind) {
          case "run_tools": {
            state.malformedInARow = action.malformed ? state.malformedInARow + 1 : 0;
            input.push(...turn.output);
            for (const [j, c] of action.calls.entries()) {
              const name = `t${label.replace(/^m/, "")}.${j}`;
              let output: string;
              if (c.kind === "reject") output = `error: ${c.why}: ${c.detail}`;
              else if (c.tool.connection === "core") {
                const r = await beating(a, d.heartbeatMs, d.log, () => runCore(env, name, c.tool.tool, c.args));
                if (r.close) close = r.close;
                output = r.text;
              } else {
                const r = await beating(a, d.heartbeatMs, d.log, () => a.tool(name, { connection: c.tool.connection, tool: c.tool.tool, args: c.args, ...(chat ? { detachDelivery: true } : {}) }));
                output = resultText(r, c.tool);
              }
              input.push({ type: "function_call_output", call_id: c.id, output });
            }
            label = `m${++m}`;
            break;
          }
          case "reply": {
            // A chat answer that only promises the answer goes back once or twice, unless the work was filed as a task.
            if (chat && PROMISE.test(action.text) && env.counters.created === 0 && judged < CONTINUE_TRIES) {
              judged++;
              const verdict = await sideCall(env, `judge:${judged}`, "checker", d.prompts.deferred.text, `The reply:\n${fence(action.text, "reply")}`);
              if ("text" in verdict && deferred(verdict.text)) {
                input.push(...turn.output, user(CONTINUE));
                label = `m${++m}`;
                break;
              }
            }
            return { reply: action.text, ...(close ? { close } : {}) };
          }
          case "stop_silent":
            return close ? { close } : {};
          case "correct":
            state.malformedInARow++;
            if (turn.kind !== "incomplete") input.push(...turn.output);
            input.push(user(action.turn));
            label = `fix${++fixes}`;
            break;
          case "fail":
            throw new Error(action.why);
          default: {
            const never: never = action;
            return never;
          }
        }
      }
    } finally {
      clearTimeout(ack);
      d.stream.done(a);
    }
  };
}
