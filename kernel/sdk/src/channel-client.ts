// The kernel's channel routes as an owner channel calls them (cards, decisions, answer claims, owner messages) plus owner notices
// and connection needs, on the module's own kernelClient. `retry` is the channel's policy for an answer the kernel couldn't give:
//   "outbox": the call came from the channel's durable outbox, which retries. A transient answer (429, 5xx) throws so the row
//             stays; a refusal for good is answered or logged and dropped, since retrying it would block every row behind it.
//   "owner":  the owner is waiting on the reply and can try again. A decision the kernel couldn't take answers in words for the
//             owner; an owner message or a release the kernel refused throws to the caller.
import type { KernelClient } from "./kernel-client.ts";

export interface Card {
  id: string; identifier: string; kind?: string; tier?: number; digest?: string;
  sentence: string; changes: string; reads: string; cost: string; requestedBy: string; replaced: boolean;
  reason?: string; review?: string | null;
  /** The card's task title, what was asked (`from`: the owner's own request a delegated task belongs to) and why it is his (kernel card-context.ts). */
  task_title?: string; asked?: { text: string; from?: string } | null; why?: string;
  tokens?: { approve: string; reject: string };
}
export type Finished = { id: string; identifier: string; state: string; outcome: "applied" | "failed" | null; outcomeText: string | null; sentence: string };
export type Ended = { id: string; identifier: string; state: string };
export type Decided = { ok: true; id: string; identifier: string; sentence: string; state: string } | { ok: false; reason: string };
export interface OwnerMessage {
  sender: string;
  text: string;
  voice?: true;
  /** Someone else's words the owner passed along: the kernel fences them as information. */
  forward?: { from: string; date: string };
  /** One file for the task the message lands on (base64 bytes, up to 10 MB): the kernel attaches it before posting the words. */
  file?: { name: string; type: string; data: string };
  task?: string;
  agent?: string;
  note?: string;
  /** This delivery's id: the kernel answers a repeat with the first result instead of posting again. */
  key?: string;
}
export type RetryPolicy = "outbox" | "owner";

const transient = (status: number) => status === 429 || status >= 500;
/** A refusal the caller can classify by its `status` (an outbox's `permanent` test: not 429 or 5xx). */
const refused = (what: string, status: number) => Object.assign(new Error(`${what} -> ${status}`), { status });

export function channelClient(kernel: Pick<KernelClient, "raw">, o: { connection: string; retry: RetryPolicy; warn: (msg: string, f?: Record<string, unknown>) => void }) {
  const { raw } = kernel;
  const outbox = o.retry === "outbox";
  /** A notice or need: a transient answer throws (the caller retries), any other refusal is logged and dropped. */
  const tell = async (path: string, body: unknown, what: string) => {
    const r = await raw("POST", path, body);
    if (transient(r.status)) throw new Error(`${what}: ${r.status}`);
    if (r.status < 200 || r.status >= 300) o.warn(what, { status: r.status });
  };
  return {
    cards: async (): Promise<{ cards: Card[]; finished: Finished[]; ended: Ended[] }> => {
      const r = await raw("GET", "/v1/channel/cards");
      if (r.status !== 200) throw new Error(`GET /v1/channel/cards -> ${r.status}`);
      const j = r.json ?? {};
      return { cards: Array.isArray(j.cards) ? j.cards : [], finished: Array.isArray(j.finished) ? j.finished : [], ended: Array.isArray(j.ended) ? j.ended : [] };
    },
    /** One pending card with fresh tokens for this channel; null once it no longer waits. Tokens bind to the card they were minted for, so a different card is never returned. */
    card: async (id: string): Promise<Card | null> => {
      const r = await raw("GET", `/v1/channel/cards?card=${encodeURIComponent(id)}`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`GET /v1/channel/cards?card= -> ${r.status}`);
      const c = Array.isArray(r.json?.cards) ? (r.json.cards[0] as Card | undefined) : undefined;
      return c?.id === id ? c : null;
    },
    decide: async (body: { token: string; sender: string; reply?: true; stale?: true }): Promise<Decided> => {
      const r = await raw("POST", "/v1/channel/decide", body);
      if (outbox && transient(r.status)) throw refused("POST /v1/channel/decide", r.status);
      // A 502 is the kernel's upstream failing after it kept the token: the token stays for a retry.
      if (r.status === 502) return { ok: false, reason: "couldn't reach the approval service (the kernel said 502); try again, or decide it on the board" };
      if (r.status !== 200) return { ok: false, reason: String(r.json?.error?.message ?? `the kernel said ${r.status}`) };
      return { ok: true, id: String(r.json.id ?? ""), identifier: String(r.json.identifier ?? ""), sentence: String(r.json.sentence ?? ""), state: String(r.json.state ?? "") };
    },
    /** The once-per-wait claim on the owner's answer to `task`'s open question (kernel answers.ts): "stale" when that wait is no longer the open one, "taken" when another delivery answered it. A retry of the delivery that holds it (`delivery`) resumes it. */
    claimAnswer: async (task: string, since: string, delivery?: string): Promise<"ok" | "stale" | "taken"> => {
      const r = await raw("POST", "/v1/answers/claim", { task, wait_since: since, ...(delivery ? { delivery } : {}) });
      if (r.status === 200) return "ok";
      if (r.status === 409) return r.json?.error === "taken" ? "taken" : "stale";
      throw refused("POST /v1/answers/claim", r.status);
    },
    releaseAnswer: async (task: string, since: string, delivery?: string): Promise<void> => {
      const r = await raw("POST", "/v1/answers/release", { task, wait_since: since, ...(delivery ? { delivery } : {}) });
      if (r.status >= 200 && r.status < 300) return;
      // A release refused for good (the wait is gone) has nothing left to release; a transient one is retried, so the claim never stays held.
      if (outbox && !transient(r.status)) { o.warn("the kernel refused an answer release; dropped", { status: r.status }); return; }
      throw refused("POST /v1/answers/release", r.status);
    },
    /** The posted task, or undefined when an outbox channel's message was refused for good (a deleted task, a removed agent) and dropped. */
    ownerMessage: async (m: OwnerMessage): Promise<{ task: { id: string; identifier: string } } | undefined> => {
      const r = await raw("POST", "/v1/channel/owner-message", m);
      if (r.status >= 200 && r.status < 300) return r.json;
      if (outbox && !transient(r.status)) { o.warn("the kernel refused an owner message; dropped", { status: r.status }); return undefined; }
      throw Object.assign(refused("POST /v1/channel/owner-message", r.status), { body: r.json });
    },
    notify: (text: string, dedupeKey: string) => tell("/v1/notify", { kind: "alert", text, dedupe_key: dedupeKey }, "owner notice not taken"),
    need: (cause: "expired" | "not_connected", detail: string) => tell("/v1/connections/need", { connection: o.connection, need: { cause, detail } }, "connection need not taken"),
  };
}
export type ChannelClient = ReturnType<typeof channelClient>;
