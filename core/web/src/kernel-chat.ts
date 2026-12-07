// The chat's calls on the kernel's Board API (core/src/board/routes.ts). Each agent has one continuous chat: a task
// (`chat_task`) whose comments are the conversation. Ids in paths are task ids (uuids), never identifiers.
import { kernel, path, type C, type Of } from "./kernel";
import { answerTask } from "./kernel-tasks";

export type Chats = Of<typeof C.Chats>;
export type ChatRow = Of<typeof C.ChatRow>;
export type Thread = Of<typeof C.IssueView>;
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
  /** An agent's chat task (`current`) and its earlier chats, newest first. */
  chats: (agent: string) => kernel.get<Chats>(path`/api/agents/${agent}/chats`),
  /** The conversation: the task's comments. */
  thread: (task: string) => kernel.get<Thread>(path`/api/tasks/${task}`),
  /** A message from the owner to the agent's chat. `request` is made once per send and resent on a retry: a repeat returns the message already posted. */
  send: (agent: string, body: string, request: string) => kernel.post<Of<typeof C.Posted>>(path`/api/agents/${agent}/chat`, { body, request }),
  /** Ends the run in progress; refused (`delivery_pending`) while it waits on a delivery, so an unknown send is never hidden. */
  stop: (task: string) => kernel.post<Of<typeof C.Stopped>>(path`/api/tasks/${task}/stop`),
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
