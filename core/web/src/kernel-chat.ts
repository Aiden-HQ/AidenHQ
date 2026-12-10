// The chat's calls on the kernel's Board API (core/src/board/routes.ts). A chat is a task that names its agent, whose comments
// are the conversation; an agent has as many as the owner starts, and `chat_task` is the one channels land in. Ids in paths
// are task ids (uuids), never identifiers.
import { kernel, path, type C, type In, type Of } from "./kernel";
import { answerTask } from "./kernel-tasks";

export type Chats = Of<typeof C.Chats>;
export type ChatRow = Of<typeof C.ChatRow>;
export type Thread = Of<typeof C.IssueView>;
export type SideChat = Of<typeof C.SideChat>;
export type CommentView = Of<typeof C.CommentView>;
export type RosterAgent = Of<typeof C.RosterAgent>;
export type DecisionRow = Of<typeof C.DecisionRow>;

const base64 = async (file: File) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};

/** A random (v4) UUID. `crypto.randomUUID` exists only on secure origins; a Board opened at its plain-http LAN address has
 * `getRandomValues` alone. */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** One request id per send, kept until it lands: a retry of the same words resends it, so the kernel posts them once. */
export function sendRequests() {
  let held: { text: string; id: string } | null = null;
  return {
    idFor: (text: string) => (held?.text === text ? held.id : (held = { text, id: uuid() }).id),
    landed: () => void (held = null),
  };
}

export const chatApi = {
  /** The roster: who the composer offers for @-mentions (`hasChat`) and their faces. */
  agents: () => kernel.get<Of<typeof C.Agents>>("/api/agents"),
  /** An agent's chats: the channel chat (`current`, `currentRow`) and a page of the others in `earlier` (`more`: older ones follow from `offset`), active before settled, newest first. */
  chats: (agent: string, offset = 0) => (offset ? kernel.get<Chats>(path`/api/agents/${agent}/chats`, { offset }) : kernel.get<Chats>(path`/api/agents/${agent}/chats`)),
  /** The conversation: the task's comments. */
  thread: (task: string) => kernel.get<Thread>(path`/api/tasks/${task}`),
  /** A message from the owner to one chat. `request` is made once per send and resent on a retry: a repeat returns the message already posted. */
  say: (task: string, body: string, request: string) => kernel.post<Of<typeof C.Posted>>(path`/api/tasks/${task}/comments`, { body, request }),
  /** The first message of a new chat with the agent (made beside its others). `request` is made once per send and resent on a retry: a repeat returns the chat already made. */
  start: (agent: string, text: string, request: string) => kernel.post<Of<typeof C.NewChatOut>>("/api/chats", { agent, text, request }),
  /** Out of the active list once the chat is at rest (refused while it works), or back. Anything said on it brings it back by itself. */
  settle: (task: string, settled: boolean) => kernel.post<Of<typeof C.ChatSettled>>(path`/api/chats/${task}/settle`, { settled }),
  /** A question about a task, in its side chat with `agent` (made by the first one): nothing is posted on the task and its agent is not woken. */
  ask: (task: string, text: string, agent: string) => kernel.post<SideChat>(path`/api/tasks/${task}/aside`, { text, agent }),
  /** A message from the owner to the agent's channel chat (made by the first one): where an @-handoff lands. `request` as for `say`. */
  send: (agent: string, body: string, request: string) => kernel.post<Of<typeof C.Posted>>(path`/api/agents/${agent}/chat`, { body, request }),
  /** Ends the run in progress; refused (`delivery_pending`) while it waits on a delivery, so an unknown send is never hidden. */
  stop: (task: string, run?: string) => kernel.post<Of<typeof C.Stopped>>(path`/api/tasks/${task}/stop`, (run ? { run } : {}) satisfies In<typeof C.StopRun>),
  /** "Not right": the owner's correction, tied to the agent reply it names. It wakes the agent. */
  notRight: (task: string, text: string, reply: string) => kernel.post<Of<typeof C.Posted>>(path`/api/tasks/${task}/not-right`, { text, reply }),
  /** A reply to the task's open question (`wait`: the question it answers), as the owner's comment on that task. */
  answer: answerTask,
  retry: (task: string) => kernel.post(path`/api/tasks/${task}/retry`),
  attach: async (task: string, file: File) =>
    kernel.post(path`/api/tasks/${task}/attachments`, { name: file.name, mime: file.type || "application/octet-stream", data: await base64(file) }),
};

/** A task's live reply text: `event: delta` with `{ attempt, delta }`, then `event: done`. */
export const streamPath = (task: string) => path`/api/tasks/${task}/stream`;
