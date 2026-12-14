import type { RequestFacts, RequestRefusal } from "../kinds/index.ts";

/**
 * The request step under a `background` policy (owner work an outsider's message caused): no send to a person or into a
 * conversation, no read that fetches an arbitrary address (`web.search`, `web.fetch`, a connection's `tools.egress`). Everything
 * else follows today's rules; a write seen beyond the workspace is reviewed first (`discloses`).
 */
export function backgroundRule(c: RequestFacts): RequestRefusal | undefined {
  if (c.visibility === "person") return { code: "background_silent", why: `${c.call.connection}.${c.call.tool} sends to a person, and this work was caused by someone else's message: only an agent they addressed answers them` };
  if (c.egress) return { code: "background_silent", why: `${c.call.connection}.${c.call.tool} reaches the web, and this work was caused by someone else's message: it works from what it already holds` };
  return undefined;
}

/**
 * Whether an allowed call under a `background` policy must pass the disclosure review before it goes out: every write that can
 * be seen beyond the workspace. A write with no declared visibility (a code push, an undeclared send) counts as external.
 */
export function discloses(c: RequestFacts): boolean {
  return c.access !== "read" && c.visibility !== "workspace" && c.visibility !== "person";
}

/** What a logged message says about who sent it and where, as the router and the request records read it. */
export type MessageFacts = {
  kind: string;
  actor: { kind: string; attestedOwner?: boolean };
  attests: boolean;
  body: { id?: string | undefined; ns?: string | undefined; account?: string | undefined; object?: string | undefined; revision?: string | undefined; bot?: boolean | undefined; deleted?: boolean | undefined; day0?: boolean | undefined };
};

/**
 * Whether a logged event is a person's message from someone other than the owner: a message a connection that attests its
 * sender logged, by a human (not a bot), that is neither a revision, a removal nor day-0 history. Only such a message is an ask.
 */
export function isOutsiderMessage(e: MessageFacts): boolean {
  if (e.kind !== "message" || e.actor.kind !== "connector" || !e.attests || e.actor.attestedOwner === true) return false;
  const b = e.body;
  return b.id !== undefined && b.bot !== true && b.revision === undefined && b.deleted !== true && b.day0 !== true;
}

/**
 * An ask's canonical key: the vendor namespace and the message it names (`object`, else its id), so the same message through
 * another door (an app and the owner's account, two mail aliases), a revision or a host-marked copy names the same ask.
 */
export const askKeyOf = (b: MessageFacts["body"]): string | undefined => {
  const object = b.object ?? b.id;
  return object === undefined ? undefined : `${b.ns ?? b.account ?? ""}|${object}`;
};

type Held = { kind: "service" | "represent" | "background"; root: string } | null;
/**
 * Why an input under `input`'s policy may not join a task held to `task`'s, or undefined when it may: a bound input only on a task
 * of its own root; on a bound task only its own root's inputs. Background work joins an unbound or another background task (the
 * attempt it wakes runs background).
 */
export function inputMismatch(task: Held, input: Held): string | undefined {
  if (input === null) return undefined;
  const bound = (p: NonNullable<Held>) => p.kind !== "background";
  if (bound(input) && (task === null || task.root !== input.root)) return "this input answers another conversation than the task's";
  if (task !== null && bound(task) && task.root !== input.root) return "this task answers another conversation than the input's";
  return undefined;
}
