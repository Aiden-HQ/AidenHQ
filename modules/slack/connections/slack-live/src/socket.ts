// @slack/socket-mode is CommonJS: default import, then destructure.
import socketMode from "@slack/socket-mode";
import type { Logger } from "pino";
import { ownCommand } from "./bind.js";
import { toSourceEvent, type Route, type SourceEvent } from "./map.js";
import { once } from "./once.js";
import { carriesCode } from "./pair.js";
import type { Kv } from "@aidenhq/sdk/sqlite";

const { SocketModeClient } = socketMode;

interface Deps {
  appToken: string;
  store: Kv;
  chat?: { owner: () => { user: string; channel: string } | undefined; deliver: (text: string) => Promise<void> };
  /** A pairing DM (pair.ts): true when it was one. `ack` acknowledges once the decision is durable, so posting the reply never holds the ack past Slack's 3 s deadline. */
  pair?: (body: unknown, ack: () => Promise<void>) => Promise<boolean>;
  bind?: { command: (body: any) => Promise<string> };
  /** A button press on one of our messages (buttons.ts pressHandler), run after the ack: Slack allows 3 s. */
  press?: (body: unknown) => Promise<void>;
  route?: () => Route;
  /** Looks up who an owner's own DM is with (it throws when it can't, so the event is redelivered, never classified without it). */
  learnDm?: (channel: string) => Promise<void>;
  tee?: (body: unknown) => void; // src_slack (sources.ts): every event that is not a pairing DM; never throws or blocks
  forward?: (e: SourceEvent) => Promise<void>;
  onState?: (s: "connected" | "disconnected") => void;
  onIngress?: (line: Record<string, string>) => void;
  /** The cutover's ingress tap (ingress-capture.ts): each envelope once it is acked, never one this module refuses to store. Never awaited. */
  capture?: (envelope: { type: string; body: unknown }) => void;
  log: Logger;
}

function ingressLine(msgType: string, body: unknown): Record<string, string> | undefined {
  if (msgType !== "events_api") return undefined;
  const b = body as { event?: Record<string, string>; event_id?: string } | null;
  const ev = b?.event;
  if (!ev) return undefined;
  const line: Record<string, string> = {};
  if (ev.type) line.type = ev.type;
  if (ev.channel_type) line.channel_type = ev.channel_type;
  if (ev.subtype) line.subtype = ev.subtype;
  if (b?.event_id) line.event_id = b.event_id;
  return line;
}

export interface Listener {
  stop: () => Promise<void>;
}

/** One Socket Mode connection: `onEvent` gets every envelope and decides the ack. A routine refresh closes the socket and reconnects without a "disconnected", so "close" drops the connection state too. */
export function listen({ appToken, onEvent, onState, log }: { appToken: string; onEvent: (msg: { type: string; body: unknown; ack: () => Promise<void> }) => Promise<void>; onState?: Deps["onState"]; log: Logger }): Listener {
  const client = new SocketModeClient({ appToken });
  let stopped = false;
  let wake: (() => void) | undefined;
  client.on("slack_event", (msg: { type: string; body: unknown; ack: () => Promise<void> }) => (stopped ? Promise.resolve() : onEvent(msg)));
  client.on("connected", () => { onState?.("connected"); log.info("socket mode connected"); });
  const down = (why: string) => { onState?.("disconnected"); log.warn(why); };
  client.on("disconnected", () => down("socket mode disconnected"));
  client.on("close", () => down(stopped ? "socket mode stopped" : "socket mode closed; reconnecting"));
  // Initial start only: 30 s doubling to 5 min. After that the client reconnects itself.
  const running = (async () => {
    for (let backoff = 30_000; !stopped; backoff = Math.min(backoff * 2, 300_000)) {
      try {
        await client.start();
        return;
      } catch (err) {
        if (stopped) return;
        log.error({ err: String(err), retryMs: backoff }, "socket mode start failed");
        await new Promise<void>((r) => { wake = r; setTimeout(r, backoff).unref?.(); });
      }
    }
  })();
  return {
    async stop() {
      stopped = true;
      wake?.();
      // ignore: the socket's own end is only awaited here
      await running.catch(() => undefined);
      // ignore: disconnecting an already closed socket
      await (client as unknown as { disconnect?: () => Promise<unknown> }).disconnect?.().catch(() => undefined);
      onState?.("disconnected");
    },
  };
}

// The per-envelope body, shared by Socket Mode and the HTTP receiver (events-http.ts).
// Persist BEFORE ack: if the insert throws we don't ack, so Slack redelivers; a duplicate event_id is a no-op. Events during a disconnect are lost (the scout scan covers it).
export function handleEnvelope({ store, chat, pair, bind, press, route, learnDm, tee, forward, onIngress, capture, log }: Omit<Deps, "appToken" | "onState">): (msg: { type: string; body: unknown; ack: () => Promise<void> }) => Promise<void> {
  const ownerDm = once(store);
  return async (msg) => {
    const kept = () => capture?.({ type: msg.type, body: msg.body });
    const ingress = ingressLine(msg.type, msg.body);
    if (ingress) (log.info(ingress, "slack event in"), onIngress?.(ingress));
    if (msg.type === "slash_commands" && bind) {
      // Acked at once (Slack allows 3 s); the answer is private to the sender, through the command's response_url.
      // ignore: the ack is best effort; Slack redelivers an unacked event
      await msg.ack().catch(() => undefined);
      kept();
      const b = msg.body as { command?: string; response_url?: string };
      if (!ownCommand(b.command) || !b.response_url) {
        // The other instance's command in a shared workspace Slack routed here by mistake: say so where the owner who sent it reads it.
        // ignore: the slash-command answer is best effort
        if (b.command && b.response_url) await fetch(b.response_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", text: `${b.command} isn't this instance's command.` }) }).catch(() => undefined);
        return;
      }
      const text = await bind.command(b).catch((err: unknown) => `Not done: ${String(err)}`);
      await fetch(b.response_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", text }) }).catch((err: unknown) => log.warn({ err: String(err) }, "slash response failed"));
      return;
    }
    if (msg.type === "interactive") {
      // ignore: the ack is best effort; Slack redelivers an unacked event
      await msg.ack().catch(() => undefined);
      kept();
      await press?.(msg.body).catch((err: unknown) => log.warn({ err: String(err) }, "button press failed"));
      return;
    }
    try {
      if (msg.type === "events_api" && pair && (await pair(msg.body, () => msg.ack()))) return;
      const ev = (msg.body as { event?: Record<string, string> } | null)?.event;
      // A pairing code that did not pair is still a live credential: never stored or forwarded as chat. An edit carries its text under `message` and may lack channel_type, so unknown counts as possibly a DM.
      if (msg.type === "events_api" && ev?.channel_type !== "channel" && ev?.channel_type !== "group" && carriesCode(ev)) {
        // ignore: the ack is best effort; Slack redelivers an unacked event
        await msg.ack().catch(() => undefined);
        return;
      }
      if (msg.type === "events_api") tee?.(msg.body);
      const owner = chat?.owner();
      if (chat && owner?.channel && msg.type === "events_api" && ev?.type === "message" && !ev.subtype && !ev.bot_id && ev.user === owner.user && ev.channel === owner.channel && ev.text?.trim()) {
        // A redelivery while the first is still posting shares its outcome, so the owner's DM is one comment; the key keeps the old `slack_chat:<ts>` mark so an earlier delivery isn't posted again.
        await ownerDm(`slack_chat:${ev.ts}`, () => chat.deliver(ev.text!.trim()));
        // ignore: the ack is best effort; Slack redelivers an unacked event
        await msg.ack().catch(() => undefined);
        kept();
        return;
      }
      // Routines' events (bot posts flagged) and messages addressed to one of our bots (`to_agent`, classified once here): an event that couldn't be stored leaves the envelope unacked, so Slack redelivers. The owner's own DM may be with an agent's app: who it is with is known first.
      const auths = (msg.body as { authorizations?: { is_bot?: boolean }[] } | null)?.authorizations ?? [];
      if (learnDm && msg.type === "events_api" && ev?.type === "message" && ev.channel_type === "im" && ev.channel && ev.channel !== owner?.channel && !auths.some((a) => a?.is_bot === true)) await learnDm(ev.channel);
      const source = msg.type === "events_api" ? toSourceEvent(msg.body, owner?.user, { ...route?.(), ...(owner?.channel ? { ownerChannel: owner.channel } : {}) }) : null;
      if (source && forward) await forward(source);
    } catch (err) {
      log.error({ err: String(err) }, "event forward failed; not acking so Slack redelivers");
      return;
    }
    await msg.ack().catch((err: unknown) => log.warn({ err: String(err) }, "socket ack failed"));
    kept();
  };
}

export function startSocket(deps: Deps): Listener {
  return listen({ appToken: deps.appToken, onState: deps.onState, log: deps.log, onEvent: handleEnvelope(deps) });
}
