// The chat's calls on the kernel's Board API (core/src/board/routes.ts). Each agent has one continuous chat: a task
// (`chat_task`) whose comments are the conversation. Ids in paths are task ids (uuids), never identifiers.
import { kernel, path, type C, type Of } from "./kernel";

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

export const chatApi = {
  /** The roster: who the composer offers for @-mentions (`hasChat`) and their faces. */
  agents: () => kernel.get<Of<typeof C.Agents>>("/api/agents"),
  /** An agent's chat task (`current`) and its earlier chats, newest first. */
  chats: (agent: string) => kernel.get<Chats>(path`/api/agents/${agent}/chats`),
  /** The conversation: the task's comments. */
  thread: (task: string) => kernel.get<Thread>(path`/api/tasks/${task}`),
  /** A message from the owner to the agent's chat. */
  send: (agent: string, body: string) => kernel.post<Of<typeof C.Posted>>(path`/api/agents/${agent}/chat`, { body }),
  /** A reply to the task's open question, as the owner's comment on that task. */
  comment: (task: string, body: string) => kernel.post(path`/api/tasks/${task}/comments`, { body }),
  retry: (task: string) => kernel.post(path`/api/tasks/${task}/retry`),
  attach: async (task: string, file: File) =>
    kernel.post(path`/api/tasks/${task}/attachments`, { name: file.name, mime: file.type || "application/octet-stream", data: await base64(file) }),
};

/** A task's live reply text: `event: delta` with `{ attempt, delta }`, then `event: done`. */
export const streamPath = (task: string) => path`/api/tasks/${task}/stream`;
