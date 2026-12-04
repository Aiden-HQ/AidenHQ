// The one way a message reaches the owner (the owner-channel module's `notify`). The kernel only carries: it queues the
// owner messages of the kernel, the board and the runner (POST /v1/notify, or queue() in process) for the module with role
// kernel.notify, which takes them (GET /v1/notify/take) and routes them like an agent's notify call, then acknowledges each
// (POST /v1/notify/ack): a taken message not acknowledged within TAKE_LEASE_MS (the router crashed, its answer was lost) is
// taken again, and only an acknowledged one goes; and it hands that
// module's sends to a channel's transport (POST /v1/notify/send → the channel's `providers.channel.transport`, with the
// channel's own token). Routing, mutes, caps, dedupe and digests are the module's, never the kernel's.
// A transport is a compose service, never a loopback or IP address: it gets a channel's token.
import http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { ModulesFile } from "./channels.ts";
import type { Target } from "./net.ts";
import { httpError as fail } from "./http.ts";
import { silentReply } from "../sdk/src/model-text.ts";
import type { Via } from "./relay.ts";
import { ensureColumns } from "./schema.ts";

/** `owner`: a routine notice batched into the owner channel's one daily digest (a release available/updated, a detector or backlog
 * notice). `report`: the approvals digest, delivered at its own scheduled time (never batched or muted). */
export const KINDS = ["decision", "done", "fyi", "alert", "digest", "owner", "report"] as const;
/**
 * `reply`: a job's reply relayed to the channel the owner wrote from (relay.ts), headed by its agent and task. `head`: the
 * kernel's question for the owner from an agent waiting on `task` (escalate.ts), headed by that agent so their reply lands there.
 */
export type Notice = { kind: (typeof KINDS)[number]; text: string; task?: string; dedupe_key?: string; reply?: { via: Exclude<Via, "board">; agent: string; issue: string }; head?: { agent: string; issue: string };
  /** The agent whose question `head` carries: the owner channel applies its mutes and the task's loop brake. */
  asker?: { id: string; key: string; roles: string[] };
  /**
   * A card newly waiting for the owner (channels.ts `notices`): routed once like any decision; the transport that takes it
   * fetches its tokens (GET /v1/channel/cards?card=<id>) and renders its buttons. `text` stands alone for one that doesn't.
   */
  card?: { id: string; identifier: string; sentence: string; url: string } };
type Resolver = { resolve: (url: string) => Promise<Target>; forget: (url: string) => void };

/** A notice from a producer's body: kind, text, and optionally the task it is about and its dedupe key. */
export function notice(b: { kind?: unknown; text?: unknown; task?: unknown; dedupe_key?: unknown }): Notice {
  const text = typeof b.text === "string" ? b.text.trim().slice(0, 3000) : "";
  if (!KINDS.includes(b.kind as Notice["kind"]) || !text) throw fail(400, "bad_request", `send {kind: ${KINDS.join("|")}, text, task?, dedupe_key?}`);
  if (b.task != null && (typeof b.task !== "string" || !/^[A-Z][A-Z0-9]*-\d+$/.test(b.task))) throw fail(400, "bad_request", "task is a task identifier (WOR-123)");
  if (b.dedupe_key != null && (typeof b.dedupe_key !== "string" || !b.dedupe_key || b.dedupe_key.length > 200)) throw fail(400, "bad_request", "dedupe_key is a short string");
  return { kind: b.kind as Notice["kind"], text, ...(b.task ? { task: b.task as string } : {}), ...(b.dedupe_key ? { dedupe_key: b.dedupe_key as string } : {}) };
}

/** A transport's host: a compose service name (compile checks the same), never an address or localhost. */
export const SERVICE_HOST = /^[a-z][a-z0-9-]*$/;
/** Text a person would read as nothing: empty, whitespace, or only hidden markers and the NO_REPLY sentinel. */
const blank = (text: unknown) => silentReply(String(text ?? "").replace(/<!--[\s\S]*?-->/g, "")).text.trim() === "";
const loopback = (ip: string) => /^127\./.test(ip) || ip === "::1" || ip === "0.0.0.0" || ip === "localhost";

const TAKE_LEASE_MS = 2 * 60_000;
/**
 * The push test (onboarding's "Send a test"): one fixed message whose buttons do nothing (`inert`). Its words claim only what
 * every channel carries — a message — so a channel that takes messages but not approval cards (Slack) doesn't read as if
 * decisions arrived there; such a transport adds its own `note` to the test's answer (post()).
 */
export const TEST_MESSAGE = { kind: "decision", text: "Test from AidenHQ: this is how messages from AidenHQ reach you. The buttons do nothing.", inert: ["Looks good", "Not now"] } as const;
/** An owner message nobody acknowledged in a week (no router installed): dropped, and logged. */
const KEEP_MS = 7 * 86_400_000;

export function createNotify({ db, modules, secret, resolver, extra = () => [], pending = () => true, log = () => {}, testHosts = false, now = Date.now }: {
  db: DatabaseSync; modules: () => ModulesFile; secret: (name: string) => string; resolver: Resolver;
  /** Whether a card still waits for the owner: a card message decided meanwhile (the router's retry) never goes. */
  pending?: (card: string) => boolean;
  /** What the kernel has for the owner at take time (the approvals digest): queued then, so it is leased and acknowledged like any other. */
  extra?: () => Notice[];
  log?: (msg: string, f?: Record<string, unknown>) => void;
  /** Tests only: transports on 127.0.0.1. */
  testHosts?: boolean;
  now?: () => number;
}) {
  db.exec(`CREATE TABLE IF NOT EXISTS owner_notify (id INTEGER PRIMARY KEY, msg TEXT NOT NULL);`);
  ensureColumns(db, "owner_notify", { at: "INTEGER", taken: "INTEGER" });
  async function post(to: string, message: unknown): Promise<{ sent: boolean; off?: true; reason?: string; note?: string }> {
    // The one send to a transport: a message with no words never goes (answered as sent, so the router doesn't retry it).
    if (blank((message as { text?: unknown } | null)?.text)) {
      log("owner message with no words not sent", { to });
      return { sent: true, reason: "no words: not sent" };
    }
    const card = (message as { card?: { id?: unknown } }).card?.id;
    if (typeof card === "string" && !pending(card)) return { sent: true, reason: "the card no longer waits: not sent" };
    const m = modules().modules?.[to];
    const url = m?.channel?.transport;
    if (!url || !m?.token) throw fail(404, "not_found", `${to} isn't an installed channel with a transport`);
    const host = new URL(url).hostname;
    if (!testHosts && (!SERVICE_HOST.test(host) || host === "localhost")) throw fail(403, "forbidden", `${to}'s transport isn't a compose service`);
    const key = secret(m.token);
    const data = Buffer.from(JSON.stringify(message));
    try {
      const target = await resolver.resolve(url);
      if (!testHosts && loopback(target.host)) throw new Error("it resolves to loopback");
      return await new Promise((resolve) => {
        const req = http.request({ host: target.host, port: target.port, path: target.path, method: "POST", timeout: 30_000, headers: { host: new URL(url).host, authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": data.length } }, (res) => {
          let text = "";
          res.setEncoding("utf8").on("data", (c) => { if (text.length < 100_000) text += c; }).on("end", () => {
            let j: { sent?: unknown; off?: unknown; note?: unknown } = {};
            try { j = JSON.parse(text); } catch { /* ignore: not sent */ }
            // off: the channel isn't set up (no bot, nobody paired), so there is nothing to retry there.
            // `note`: what the transport says of this kind of message (the test's: whether approvals arrive here too).
            const note = typeof j.note === "string" && j.note.trim() ? { note: j.note.trim().slice(0, 200) } : {};
            resolve(res.statusCode === 200 && j.sent === true ? { sent: true, ...note } : { sent: false, ...(j.off === true ? { off: true as const } : {}), reason: `the transport answered ${res.statusCode}` });
          });
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (e) => { resolver.forget(url); resolve({ sent: false, reason: `unreachable (${e.message})` }); });
        req.end(data);
      });
    } catch (e) {
      return { sent: false, reason: `unreachable (${(e as Error).message})` };
    }
  }
  const router = (roles: string[]) => { if (!roles.includes("kernel.notify")) throw fail(403, "forbidden", "only the owner's router (role kernel.notify) takes and sends owner messages"); };
  const queue = (n: Notice) => {
    if (blank(n.text)) return void log("owner message with no words not queued", { kind: n.kind, task: n.task ?? null });
    db.prepare("INSERT INTO owner_notify (msg, at) VALUES (?, ?)").run(JSON.stringify(n), now());
    const old = db.prepare("DELETE FROM owner_notify WHERE at < ?").run(now() - KEEP_MS).changes;
    if (old) log("owner messages nobody took in a week dropped", { n: old });
  };
  return {
    queue,
    /**
     * Up to 50 messages, oldest first, each with its `id` to acknowledge; a taken one comes back after TAKE_LEASE_MS unacknowledged.
     * `silent`: the channel modules that never ring the owner (`providers.channel.silent`), tried last for decisions and alerts.
     */
    take(roles: string[]): { messages: (Notice & { id: number })[]; silent: string[] } {
      router(roles);
      // One transaction: what extra() marks as announced (a card's notice) is queued with it, or neither is.
      db.exec("BEGIN IMMEDIATE");
      try { for (const n of extra()) queue(n); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
      const rows = db.prepare("UPDATE owner_notify SET taken = ? WHERE id IN (SELECT id FROM owner_notify WHERE taken IS NULL OR taken < ? ORDER BY id LIMIT 50) RETURNING id, msg").all(now(), now() - TAKE_LEASE_MS) as { id: number; msg: string }[];
      const silent = Object.entries(modules().modules ?? {}).filter(([, m]) => m.channel?.silent === true).map(([name]) => name);
      return { messages: rows.sort((x, y) => x.id - y.id).map((r) => ({ ...(JSON.parse(r.msg) as Notice), id: r.id })), silent };
    },
    /** The router has the messages it took (routed, or kept by it for its own retry): they go. */
    ack(roles: string[], b: { ids?: unknown }) {
      router(roles);
      const ids = Array.isArray(b?.ids) ? b.ids.filter((x): x is number => Number.isInteger(x)) : [];
      if (!ids.length) throw fail(400, "bad_request", "send {ids: [the taken messages' ids]}");
      for (const id of ids) db.prepare("DELETE FROM owner_notify WHERE id = ?").run(id);
      return { acked: ids.length };
    },
    /** One message to one channel's transport; `sent` is the transport's answer (false when it is down; `off` when not set up). */
    async send(roles: string[], b: { to?: unknown; message?: unknown }): Promise<{ sent: boolean; off?: true; reason?: string }> {
      router(roles);
      if (!b.message || typeof b.message !== "object") throw fail(400, "bad_request", "send {to, message}");
      return post(String(b.to), b.message);
    },
    /**
     * The push test (the board's key): the fixed test card to exactly `to`'s transport, its own answer back. Never queued for
     * the router (no owner_notify row), never retried, never routed elsewhere.
     */
    test(b: { to?: unknown }): Promise<{ sent: boolean; off?: true; reason?: string; note?: string }> {
      if (typeof b?.to !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(b.to)) throw fail(400, "bad_request", "send {to: a channel module}");
      return post(b.to, TEST_MESSAGE);
    },
  };
}
export type Notify = ReturnType<typeof createNotify>;
