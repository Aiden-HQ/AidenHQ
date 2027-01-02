// The chat's calls on the kernel's Board API (core/src/board/routes.ts). A chat is a task that names its agent, whose comments
// are the conversation; an agent has as many as the owner starts, and the standing one is where channels land. Ids in paths
// are task ids (uuids), never identifiers.
import { api, path, type C, type Of } from "./kernel";

export type Chats = Of<typeof C.Chats>;
export type ChatRow = Of<typeof C.ChatRow>;
export type Thread = Of<typeof C.IssueView>;
export type SideChat = Of<typeof C.SideChat>;
export type CommentView = Of<typeof C.CommentView>;
export type RosterAgent = Of<typeof C.RosterAgent>;
export type DecisionRow = Of<typeof C.DecisionRow>;

/** A chat as a list names it: the standing one has its own name, whatever its task is titled. */
export const STANDING_CHAT = "Messages and updates";
export const chatTitle = (c: ChatRow) => (c.standing ? STANDING_CHAT : c.task.title);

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
  /** A page of an agent's chats, newest first (`more`: older ones follow from `offset`). */
  chats: (agent: string, offset = 0, limit?: number) => api("GET /api/agents/:key/chats", { params: { key: agent }, ...(offset || limit ? { input: { ...(offset ? { offset } : {}), ...(limit ? { limit } : {}) } } : {}) }),
  /** The first message of a new chat with the agent (made beside its others). `request` is made once per send and resent on a retry: a repeat returns the chat, message and files already made. */
  start: async (agent: string, text: string, request?: string, files: File[] = []) =>
    api("POST /api/chats", {
      input: {
        agent,
        text,
        ...(request ? { request } : {}),
        ...(files.length
          ? { files: await Promise.all(files.map(async (f) => ({ name: f.name, mime: f.type || "application/octet-stream", data: await base64(f) }))) }
          : {}),
      },
    }),
  /** A question about a task, in its side chat with `agent` (made by the first one): nothing is posted on the task and its agent is not woken. */
  ask: (task: string, text: string, agent: string) => api("POST /api/tasks/:id/aside", { params: { id: task }, input: { text, agent } }),
  /** "Not right": the owner's correction, tied to the agent reply it names. It wakes the agent. */
  notRight: (task: string, text: string, reply: string) => api("POST /api/tasks/:id/not-right", { params: { id: task }, input: { text, reply } }),
  attach: async (task: string, file: File) =>
    api("POST /api/tasks/:id/attachments", { params: { id: task }, input: { name: file.name, mime: file.type || "application/octet-stream", data: await base64(file) } }),
};

/** A task's live reply text: `event: delta` with `{ attempt, delta }`, then `event: done`. */
export const streamPath = (task: string) => path`/api/tasks/${task}/stream`;
