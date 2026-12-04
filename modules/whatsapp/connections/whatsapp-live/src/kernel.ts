// The kernel as whatsapp-live calls it with the module's own token (whatsapp_token): the event log (kernel.events), owner notices and connection needs (kernel.owner-notice), and the Aiden chat's channel routes (owner messages, card tokens, decisions, answer claims).
import type { Logger } from "pino";
import { channelClient, type ChannelClient } from "@aidenhq/sdk/channel-client";
import { kernelEvents } from "@aidenhq/sdk/event-send";
import { kernelClient } from "@aidenhq/sdk/kernel-client";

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

export type Kernel = Pick<ChannelClient, "notify" | "need" | "card" | "decide" | "claimAnswer" | "releaseAnswer" | "ownerMessage"> & { events: ReturnType<typeof kernelEvents> };

/** The channel routes are called from the outbox's owner drain, which retries: a 429 or 5xx throws so the row stays, a refusal for good is answered or dropped. */
export function createKernel(o: { url: string; token: string; log: Pick<Logger, "warn">; fetcher?: typeof fetch }): Kernel {
  const client = kernelClient(o.url, o.token, { timeoutMs: 15_000, ...(o.fetcher ? { fetcher: o.fetcher } : {}) });
  return {
    events: kernelEvents(o.url, o.token, "whatsapp_account", o.fetcher),
    ...channelClient(client, { connection: "whatsapp_account", retry: "outbox", warn: (msg, f) => o.log.warn({ ...f }, msg) }),
  };
}
