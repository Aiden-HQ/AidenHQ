// The kernel, as whatsapp-live calls it with the module's own token (whatsapp_token): the event log (role kernel.events),
// owner notices and connection needs (kernel.owner-notice), and the channel routes of the Aiden chat (owner messages, card
// tokens, decisions, answer claims).
import type { Logger } from "pino";
import { kernelEvents } from "./aidenhq-sdk/event-send.js";

/** An event for the kernel's log (kernel/src/events.ts SourceEvent), as whatsapp-live sends it. */
export type SourceEvent = {
  connection: "whatsapp_account";
  resource: string;
  id: string;
  kind: "message";
  author?: string;
  text?: string;
  truncated?: boolean;
  /** The message this event is about (the message itself by default); an edit or a delete is a new event about it. */
  object?: string;
  revision?: string;
  deleted?: true;
  /** The message is the owner's own (the outgoing flag, never its text). The kernel honours it only from a connector with role kernel.attest-owner. */
  from_owner?: boolean;
  labels?: string[];
  /** No `thread`: a WhatsApp chat is one conversation for summons. A reply chain's root is data.thread. */
  data?: Record<string, string | number | boolean | null>;
};

/** A pending card as GET /v1/channel/cards?card=<id> returns it (the shape channel-telegram reads). */
export type Card = {
  id: string; identifier: string; sentence: string; changes: string; reads: string; cost: string; requestedBy: string; replaced: boolean;
  reason?: string; review?: string | null; tokens?: { approve: string; reject: string };
};
export type Decided = { ok: true; id: string; identifier: string; sentence: string; state: string } | { ok: false; reason: string };
/** `forward`: the message is someone else's words the owner passed along; the kernel fences it as information (as for channel-telegram). */
export type OwnerMessage = { sender: "owner"; text: string; task?: string; forward?: { from: string; date: string }; key?: string };

export interface Kernel {
  /** The event log's calls (aidenhq-sdk/event-send.ts): the batch POST the drain sends through, and the chats it states as its scope. */
  events: ReturnType<typeof kernelEvents>;
  /** notify and need throw when the kernel can't be reached or answers 429 or 5xx (the caller retries); any other refusal is logged and dropped. */
  notify(text: string, dedupeKey: string): Promise<void>;
  need(cause: "expired" | "not_connected", detail: string): Promise<void>;
  /** One pending card with tokens minted for this channel; undefined once it is no longer pending (404). */
  card(id: string): Promise<Card | undefined>;
  decide(token: string): Promise<Decided>;
  /** A retry of the delivery that holds the claim resumes it (its `delivery` is the outbox key), not `taken`. */
  claimAnswer(task: string, since: string, delivery?: string): Promise<"ok" | "stale" | "taken">;
  releaseAnswer(task: string, since: string, delivery?: string): Promise<void>;
  ownerMessage(m: OwnerMessage): Promise<void>;
}

export function createKernel(o: { url: string; token: string; log: Pick<Logger, "warn">; fetcher?: typeof fetch }): Kernel {
  const base = o.url.replace(/\/$/, "");
  const f = o.fetcher ?? fetch;
  const call = (method: string, path: string, body?: unknown) =>
    f(`${base}${path}`, { method, headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
  const transient = (res: Response) => res.status === 429 || res.status >= 500;
  const report = async (res: Response, what: string) => {
    if (transient(res)) throw new Error(`${what}: ${res.status}`);
    if (!res.ok) o.log.warn({ status: res.status }, what);
  };
  return {
    events: kernelEvents(base, o.token, "whatsapp_account", f),
    async notify(text, dedupeKey) {
      await report(await call("POST", "/v1/notify", { kind: "alert", text, dedupe_key: dedupeKey }), "owner notice not taken");
    },
    async need(cause, detail) {
      await report(await call("POST", "/v1/connections/need", { connection: "whatsapp_account", need: { cause, detail } }), "connection need not taken");
    },
    async card(id) {
      const res = await call("GET", `/v1/channel/cards?card=${encodeURIComponent(id)}`);
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`GET /v1/channel/cards -> ${res.status}`);
      return ((await res.json()) as { cards?: Card[] }).cards?.[0];
    },
    async decide(token) {
      const res = await call("POST", "/v1/channel/decide", { token, sender: "owner", reply: true });
      const j = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (transient(res)) throw new Error(`POST /v1/channel/decide -> ${res.status}`);
      if (res.status !== 200) return { ok: false, reason: String(j?.error?.message ?? `the kernel said ${res.status}`) };
      return { ok: true, id: String(j.id ?? ""), identifier: String(j.identifier ?? ""), sentence: String(j.sentence ?? ""), state: String(j.state ?? "") };
    },
    async claimAnswer(task, since, delivery) {
      const res = await call("POST", "/v1/answers/claim", { task, wait_since: since, ...(delivery ? { delivery } : {}) });
      if (res.status === 200) return "ok";
      if (res.status === 409) return ((await res.json().catch(() => ({}))) as any)?.error === "taken" ? "taken" : "stale";
      throw new Error(`POST /v1/answers/claim -> ${res.status}`);
    },
    async releaseAnswer(task, since, delivery) {
      await call("POST", "/v1/answers/release", { task, wait_since: since, ...(delivery ? { delivery } : {}) }).catch(() => undefined);
    },
    async ownerMessage(m) {
      const res = await call("POST", "/v1/channel/owner-message", m);
      // A refusal for good (a deleted task, a removed agent) is dropped: retrying it would block every later owner message.
      if (transient(res)) throw new Error(`POST /v1/channel/owner-message -> ${res.status}`);
      if (!res.ok) o.log.warn({ status: res.status }, "the kernel refused an owner message; dropped");
    },
  };
}
