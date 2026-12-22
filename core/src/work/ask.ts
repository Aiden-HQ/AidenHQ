import { refuse, type Actor, type Authority, type Refusal, type TaskId } from "../kinds/index.ts";
import { claimEffect, recordEffect } from "../engine/index.ts";
import { askNotice } from "./attempt.ts";
import type { Asker } from "./decide.ts";
import { questionTarget, type AskRoute } from "./requester.ts";
import { applyTask, comment, tellRequester, waitOn, WaitOnRow, type W } from "./tasks.ts";

// A handoff that waits on an answer is the task's open question, as an `ask` is: the Board reads the question and its
// one-tap choices from the newest `ask` effect's comment.
export const asked = async (w: W, effect: { key: string; item: string }, comment: string) => {
  const key = `${effect.key}:question`;
  if ((await claimEffect(w, key, effect.item, "ask")).fresh) await recordEffect(w, key, comment);
};

/**
 * A question that waits on its answer without holding the run: the comment, the task's open ask (with its one-tap form), the
 * requester told, and the task waiting on the reply, which wakes it. A Codex turn's `ask` is this, and so is a handoff of a task that stays the agent's.
 * `asker`: the module that asked for the run, which may end the wait itself (`settleAsk`).
 */
export async function askAndWait(w: W, by: { actor: Actor; authority: Authority; effect: { key: string; item: string } }, t: { id: TaskId; number: number }, q: { question: string; route: AskRoute; asker?: Asker }): Promise<Refusal | undefined> {
  const { question, route } = q;
  const target = await questionTarget(w, t.id, route);
  if (target.refusal) return refuse("notify_limit", target.refusal);
  await asked(w, by.effect, await comment(w, t.id, { body: question, by: by.actor }));
  const wait = `handoff:${by.effect.key}`;
  const body = { kind: "child.needs", child: t.id, number: t.number, question };
  const notice = { ...askNotice(question, wait), ...(route.subject ? { subject: route.subject } : {}) };
  const requester = await tellRequester(w, t.id, { question: route }, { key: wait, item: by.effect.item, title: `Answer a question: ${question.slice(0, 80)}`, body, notice, by: by.actor, authority: by.authority, to: target.to });
  await waitOn(w, t.id, { kind: "reply", wait, requester, ...(q.asker ? { asker: q.asker } : {}) });
}

/** The effect key of the question a module asks under its own `key`. */
export const moduleAskKey = (module: string, key: string) => `module-ask:${module}:${key}`;

/**
 * A module ends the question it asked (the owner acted on its page, or its deadline passed): the task goes on with the outcome,
 * under the authority the asking run had. False when that question is no longer what the task waits on (answered in words, or
 * the task closed or moved), so a second end changes nothing.
 */
export async function settleAsk(w: W, module: string, task: TaskId, o: { key: string; label: string; outcome: string }): Promise<boolean> {
  const { rows } = await w.tx.query("select waiting_on from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  const on = WaitOnRow.nullable().parse(rows[0]?.waiting_on ?? null);
  const wait = `handoff:${moduleAskKey(module, o.key)}`;
  if (on?.kind !== "reply" || on.wait !== wait || on.asker?.module !== module) return false;
  const body = { kind: "wait.ended", source: module, key: o.key, label: o.label, outcome: o.outcome };
  await applyTask(w, task, { kind: "ask_settled", wait, input: { sender: { kind: "system" }, authority: on.asker.authority, body } });
  return true;
}
