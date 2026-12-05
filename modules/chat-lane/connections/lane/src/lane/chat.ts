// A lane agent's chat task: the only place its conversation lives (kernel/src/lane.ts). Read through the kernel's control-plane read route; written through POST /v1/channel/exchange, where the kernel posts the owner's words as the owner and the lane's replies as the agent, each posted once per key ([A-Za-z0-9_-]).
// Roles come from the kernel's tag and the comment's author, never from the text: a comment by anyone but the owner or this agent's own lane reply is information on the task, not the owner's words.
// An app thread (config.ts `thread`) is one viewer's lines on the app's task: the kernel posts each ask as the agent tagged
// `kind=viewer` with the viewer and request (`lane-v<viewer>-<request>`), and every reply's turn names the viewer (`a<viewer>-…`).
// Its history is only the lines tagged with its viewer: other viewers' turns, the owner's notes and the app's records never enter.
import type { LaneAgent } from "./config.js";

export interface ChatLine {
  id: string;
  role: "owner" | "agent" | "viewer" | "other";
  text: string;
  at: number;
  via?: string;
  /** An app thread's line: its viewer; a viewer's line also its request and who asked (the kernel's first line). */
  viewer?: string;
  request?: string;
  who?: string;
}

export interface Chat {
  history(agent: LaneAgent, since: number, limit: number): Promise<ChatLine[]>;
  said(agent: LaneAgent, key: string, text: string, via: string): Promise<void>;
  /** A reply, posted as the agent under `key` (once per key); `answers`: the id of the newest owner comment the turn read;
   * `firstFor`: the same id on an acknowledgement, which only times the first reply and is not the answer. On an app thread,
   * `answers` (a viewer's line) also answers that viewer's open asks up to that line. */
  reply(agent: LaneAgent, key: string, text: string, answers?: string, firstFor?: string, asks?: string[]): Promise<number | void>;
}

type Kernel = (method: string, path: string, body?: unknown) => Promise<any>;
interface Comment { id: string; body?: string; authorAgentId?: string | null; authorUserId?: string | null; createdAt?: string; deletedAt?: string | null }

/** The kernel's self tag on a lane post: `kind=owner` the owner's words it posted, `kind=lane` the agent's reply, `kind=viewer` an app viewer's ask. */
const TAG = /\n*<!-- aidenhq:job=lane-([\w-]+) kind=(owner|lane|viewer) -->\s*$/;
const VIEWER_JOB = /^v([0-9a-f]{10})-([0-9a-f]{12})$/;
const THREAD_TURN = /^a([0-9a-f]{10})-/;
/** An app thread's page of its task's comments: a shared task, so one viewer's lines are found among everyone's. */
const THREAD_PAGE = 500;

export function lineOf(agent: LaneAgent, c: Comment): ChatLine {
  const body = String(c.body ?? "");
  const tag = TAG.exec(body);
  const [job, side] = [tag?.[1] ?? "", tag?.[2]];
  const text = body.replace(TAG, "");
  const at = Date.parse(c.createdAt ?? "") || 0;
  // The tag is read before the author: the kernel posts a viewer's words as the agent, and they are never the owner's.
  if (side === "viewer" && c.authorAgentId === agent.id) {
    const v = VIEWER_JOB.exec(job);
    const nl = text.indexOf("\n");
    if (v) return { id: c.id, role: "viewer", text: nl < 0 ? "" : text.slice(nl + 1), who: nl < 0 ? text : text.slice(0, nl), at, viewer: v[1], request: `req_${v[2]}` };
  }
  if (side === "lane" && c.authorAgentId === agent.id) {
    const v = THREAD_TURN.exec(job)?.[1];
    return { id: c.id, role: "agent", text, at, ...(v ? { viewer: v } : {}) };
  }
  if (c.authorUserId && !c.authorAgentId) {
    const label = side === "owner" ? /^\[([a-z]+)\] /.exec(text) : null;
    return { id: c.id, role: "owner", text: label ? text.slice(label[0].length) : text, at, ...(label ? { via: label[1] } : {}) };
  }
  return { id: c.id, role: "other", text, at };
}

/** `handedOff`: a request a background task answers; an ordinary reply never closes it. */
export function kernelChat(kernel: Kernel, handedOff: (request: string) => boolean = () => false): Chat {
  // A thread's reply names the asks it answers: by each viewer line, that viewer's asks up to it in the history the turn read
  // (the kernel answers those still open and leaves the rest).
  const requests = new Map<string, string[]>();
  return {
    async history(agent, since, limit) {
      const list = (await kernel("GET", `/v1/cp/read/api/issues/${encodeURIComponent(agent.chatTask)}/comments?order=desc&limit=${agent.thread ? THREAD_PAGE : limit}`)) as Comment[];
      let lines = (Array.isArray(list) ? list : []).filter((c) => !c.deletedAt).map((c) => lineOf(agent, c)).filter((l) => l.at >= since);
      if (agent.thread) {
        lines = lines.filter((l) => l.viewer === agent.thread!.viewer).slice(0, limit).sort((a, b) => a.at - b.at);
        if (requests.size > 5000) requests.clear();
        let upTo: string[] = [];
        for (const l of lines) if (l.request) requests.set(l.id, (upTo = [...upTo, l.request]).slice(-50));
        return lines;
      }
      return lines.sort((a, b) => a.at - b.at);
    },
    async said(agent, key, text, via) {
      if (agent.thread) throw new Error("an app thread's words are posted by the kernel, never the lane");
      await kernel("POST", "/v1/channel/exchange", { agent: agent.id, turn: key, owner_text: text, via });
    },
    async reply(agent, key, text, answers, firstFor, named) {
      const t = agent.thread;
      const asks = named ?? (t && answers ? requests.get(answers)?.filter((r) => !handedOff(r)) : undefined);
      const r = await kernel("POST", "/v1/channel/exchange", { agent: agent.id, turn: t ? `a${t.viewer}-${key}` : key, reply: text, ...(answers ? { answers } : {}), ...(firstFor ? { first_for: firstFor } : {}), ...(t ? { app: t.app } : {}), ...(asks ? { requests: asks } : {}) });
      if (named) return Number(r?.answered ?? 1); // how many of the named asks were still open
    },
  };
}
