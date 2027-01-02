import { backoff, sourceGap, z, type HostApi } from "@aidenhq/core-sdk";
import { deliveryFailed, deliveryStored } from "./health.ts";
import { isObj, retryAfterMs, str } from "./map.ts";
import { feedGap } from "./live.ts";
import { pinsScope } from "./source.ts";

// One Socket Mode connection kept up for as long as it is wanted: ask Slack for an address, connect, store each envelope through
// `sources.push` and ack it after the commit, reconnect on `disconnect` and on errors. The instance's bot and each agent's own
// app run the same loop on a stream of their own (a call holds several, by name); they differ in the key that opens it and in
// what an envelope becomes (src/socket.ts, src/agents.ts).

const API = "https://slack.com/api/apps.connections.open";
// Waiting for the owner to configure it, or for something to change.
export const IDLE_MS = 30_000;
// The wait after a failed open or a connection that never said hello: 30 s doubling to 5 min.
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 300_000;
// A routine refresh (`disconnect`) reconnects at once; a connection that Slack closed and that had lived a minute does too.
// One that dies young without a `disconnect` waits 1 s, then 2 s, doubling to 5 min, so a flapping path never hammers Slack.
const REFRESH_MS = 1_000;
const HEALTHY_MS = 60_000;
// A refresh whose replacement says hello within this long of the old one closing missed nothing; any longer wait is a gap.
const SMOOTH_MS = 10_000;
// While connected, whether the connection is still wanted is asked this often.
export const RECHECK_MS = 30_000;
// How long Slack gets to close the socket after saying `disconnect`, before it is closed here.
const CLOSE_WAIT_MS = 30_000;
// How long a close made here may take: the host cuts a socket whose peer never answers the close after 30 s.
const GONE_WAIT_MS = 35_000;

const Frame = z.looseObject({ type: z.string().optional(), envelope_id: z.string().optional(), payload: z.unknown().optional(), reason: z.string().optional(), num_connections: z.number().optional(), connection_info: z.looseObject({ app_id: z.string().optional() }).optional() });
// What the host hands over for the socket's end.
const Closed = z.object({ closed: z.string() });
const ENVELOPES = new Map([["events_api", "ordered"], ["interactive", "own"]]);

// The conversation an envelope's event is in: where a delivery that was not stored is owed.
// (A pin's is the pins scope, whose listing is what reads it back.)
const channelOf = (payload: unknown): string | undefined => {
  const p = isObj(payload) ? payload : {};
  const body = isObj(p.body) ? p.body : p;
  const ev = isObj(body.event) ? body.event : {};
  if (str(ev.type)?.startsWith("reaction_") && str(body.team_id)) return pinsScope(String(body.team_id));
  return str(ev.channel) ?? str(isObj(ev.item) ? ev.item.channel : undefined);
};

// A conversation the live feed delivered into: one a later gap in the feed owes (src/live.ts `feedGap`).
const seen = async (ctx: HostApi, scope: string | undefined) => {
  if (scope) await ctx.db.query("insert into mod_slack.feed_seen (scope) values ($1) on conflict (scope) do update set at = now()", [scope]);
};

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

// A key that is not there yet: waiting, not a fault.
export class NotConfigured extends Error {}
class Retry extends Error {
  readonly afterMs: number;
  constructor(message: string, afterMs: number) {
    super(message);
    this.afterMs = afterMs;
  }
}
// The host refuses a secret it has no value for in these words.
const MISSING = /^secret \S+ (is not set|has no \w+ for \S+)$/;

export type Key = { secret: string; secret_key?: string; secret_field?: string };

// Slack's ticket to one connection: the address carries it, so it appears in no message of ours.
export async function openAddress(ctx: HostApi, key: Key): Promise<string> {
  const res = await ctx.http.fetch({ url: API, method: "POST", ...key }).catch((err: unknown) => {
    throw err instanceof Error && MISSING.test(err.message) ? new NotConfigured(err.message) : err;
  });
  if (res.status === 429) throw new Retry("slack: apps.connections.open is rate limited", retryAfterMs(res.headers));
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = undefined;
  }
  const o = isObj(json) ? json : {};
  const url = str(o.url);
  if (o.ok !== true || !url) throw new Error(`slack: apps.connections.open: ${str(o.error) ?? String(res.status)}`);
  return url;
}

export type Link = {
  // The stream's name on the call, and what a log line calls it.
  name: string;
  // The address for a new connection; throws `NotConfigured` while there is nothing to connect with.
  address(): Promise<string>;
  // What an envelope is stored as; undefined stores nothing (and is acked). A throw leaves it unstored and unacked.
  envelope(type: string, payload: unknown): Promise<{ type: string; payload: unknown } | undefined>;
  // Told once when waiting for a key, so the owner can be told too.
  waiting?(err: NotConfigured): Promise<void>;
  // Asked once Slack said hello (with the app the connection is for): false ends the connection and stores nothing from it.
  hello?(appId: string | undefined): Promise<boolean>;
  // Asked every RECHECK_MS while connected: `stay`, `restart` (a new connection) or `stop` (the loop ends).
  watch?(): Promise<"stay" | "restart" | "stop">;
  // Told each time a connection has ended, however it ended.
  ended?(): Promise<void>;
};

export const sleeper = (signal: AbortSignal) => (ms: number) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => (clearTimeout(t), signal.removeEventListener("abort", done), resolve());
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

export async function connectLoop(ctx: HostApi, signal: AbortSignal, link: Link): Promise<void> {
  const sleep = sleeper(signal);
  let failures = 0;
  let flaps = 0;
  let told = false;
  // Whether the last connection ended as Slack asked (a routine refresh) and this one followed at once: nothing was missed. Any other
  // way a connection began (the listen starting, a takeover, a drop) is a gap the kernel recovers from its own coverage.
  let smooth = false;
  let endedAt = 0;
  const fail = async (err: unknown) => {
    console.error(`slack: socket mode (${link.name}) could not run (retrying)`, errText(err));
    await sleep(err instanceof Retry ? err.afterMs : backoff(failures, { firstMs: BACKOFF_MIN_MS, maxMs: BACKOFF_MAX_MS }));
    failures++;
  };

  while (!signal.aborted) {
    let url: string;
    try {
      url = await link.address();
    } catch (err) {
      if (err instanceof NotConfigured) {
        if (!told) await link.waiting?.(err).then(() => (told = true), () => undefined);
        await sleep(IDLE_MS);
      } else await fail(err);
      continue;
    }

    // A claim lost (or the call ended) while the address was being asked for opens nothing.
    if (signal.aborted) return;
    // Frames are handled in order, each only after the one before; the socket's end is the host's `{ closed }` frame.
    let chain: Promise<void> = Promise.resolve();
    const pending = new Set<Promise<void>>();
    let ended: (why: string) => void = () => undefined;
    const closed = new Promise<string>((resolve) => (ended = resolve));
    let hello = false;
    let refresh = false;
    let rejected: string | undefined;
    let restart = false;
    let stop = false;
    const started = Date.now();
    // Nothing is stored until the connection proved to be the one wanted (`hello`); a connection that is not is never acked.
    let proven: (ok: boolean) => void = () => undefined;
    const ok = new Promise<boolean>((resolve) => (proven = resolve));
    if (!link.hello) proven(true);

    const ack = async (envelopeId: string) => {
      // A lost ack is Slack's redelivery, which stores nothing twice.
      await ctx.stream.send({ envelope_id: envelopeId }, link.name).catch((err: unknown) => console.error(`slack: a socket mode ack (${link.name}) was not sent`, errText(err)));
    };
    // The delivery's own push: `true` once it is stored (or there is nothing to store), or refused for good (another workspace's installation).
    const store = async (type: string, payload: unknown): Promise<boolean> => {
      if (!(await ok) || signal.aborted) return false;
      let answer: unknown;
      try {
        const e = await link.envelope(type, payload);
        if (e === undefined) return true;
        // A hold given up while the delivery was prepared never pushes it: another listen may hold the sockets now.
        if (signal.aborted) return false;
        answer = await ctx.host("sources.push", e);
      } catch (err) {
        // The host refused the push (a lost lease, a closed call), or the delivery could not be made ready: nothing was stored.
        answer = { why: errText(err) };
      }
      if (z.object({ committed: z.literal(true) }).safeParse(answer).success) {
        await deliveryStored(ctx, link.name).catch(() => undefined);
        await seen(ctx, channelOf(payload)).catch((err: unknown) => console.error(`slack: a delivery's conversation (${link.name}) was not noted`, errText(err)));
        return true;
      }
      // A payload for another workspace's installation is never ours: acking it ends Slack's retries.
      if (z.object({ code: z.literal("installation") }).safeParse(answer).success) return true;
      const why = errText(isObj(answer) ? answer.why : "");
      console.error(`slack: a ${type} delivery (${link.name}) was not stored`, why);
      await deliveryFailed(ctx, link.name, why || "no reason given").catch(() => undefined);
      // Slack retries it a few times and then drops it: the conversation is owed, so a poll reads it back whatever happens.
      const channel = channelOf(payload);
      await (channel ? sourceGap(ctx, { scopes: [channel] }) : feedGap(ctx)).catch((err: unknown) => console.error(`slack: the gap of a delivery (${link.name}) was not recorded`, errText(err)));
      return false;
    };

    // Once this connection is over (stopped, replaced, rejected, cancelled), nothing more of it is stored.
    let over = false;
    let missed = false;
    let gone: () => void = () => undefined;
    const goneFrame = new Promise<true>((resolve) => (gone = () => resolve(true)));
    const onFrame = (raw: unknown) => {
      const end = Closed.safeParse(raw);
      if (end.success) {
        gone();
        return void chain.then(() => ended(end.data.closed));
      }
      if (over) return void (missed = true);
      if (typeof raw !== "string") return;
      let frame: z.infer<typeof Frame>;
      try {
        frame = Frame.parse(JSON.parse(raw));
      } catch {
        return;
      }
      const type = frame.type ?? "";
      if (type === "hello") {
        hello = true;
        failures = 0;
        // Slack splits events among the connections of one app-level token: a second one (another instance, an old
        // process) halves what this one sees.
        if ((frame.num_connections ?? 1) > 1) console.error(`slack: ${frame.num_connections} Socket Mode connections (${link.name}) hold this app-level token: Slack splits its events between them, so some never reach this instance. Stop the other consumer.`);
        chain = chain.then(async () => {
          const good = link.hello ? await link.hello(frame.connection_info?.app_id).catch((err: unknown) => (console.error(`slack: ${link.name} could not be proven`, errText(err)), false)) : true;
          proven(good === true);
          if (good !== true) {
            rejected = "the app this connection is for was not proven";
            return ended(rejected);
          }
          // What may have arrived while it was down is owed from the kernel's own coverage, so a quiet reconnect reads back nothing new.
          if (!(smooth && Date.now() - endedAt < SMOOTH_MS)) await feedGap(ctx).catch((err: unknown) => console.error(`slack: the gap of a reconnect (${link.name}) was not recorded`, errText(err)));
        });
        return;
      }
      if (type === "disconnect") {
        // Slack closes the socket itself shortly; a new address is asked for once it has.
        refresh = true;
        const wait = setTimeout(() => ended("slack left open the socket it asked to replace"), CLOSE_WAIT_MS);
        void closed.then(() => clearTimeout(wait));
        return;
      }
      if (!ENVELOPES.has(type) || !frame.envelope_id) return;
      const envelopeId = frame.envelope_id;
      // Stored before it is acked, for every kind: a push that did not commit leaves the envelope unacked, so Slack sends
      // it again. Events keep their order; a press, which Slack wants answered within 3 s, never waits behind them.
      const deliver = async () => {
        if (await store(type, frame.payload)) await ack(envelopeId);
      };
      if (ENVELOPES.get(type) === "ordered") chain = chain.then(deliver);
      else {
        const own = deliver().finally(() => pending.delete(own));
        pending.add(own);
      }
    };

    // Whether the connection is still wanted (the setting, the token pair, the account that holds it).
    const recheck = setInterval(() => {
      void link.watch?.().then(
        (v) => {
          if (v === "stay" || stop || restart) return;
          if (v === "stop") stop = true;
          else restart = true;
          ended("no longer wanted as it was");
        },
        // A lookup that failed says nothing: the socket stays.
        () => undefined,
      );
    }, RECHECK_MS);
    const cancel = () => ended("cancelled");
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await ctx.stream.open({ url, kind: "websocket", name: link.name }, onFrame);
      await closed;
    } catch (err) {
      // The socket did not open; the address is single-use, so the next try asks Slack for a new one.
      clearInterval(recheck);
      signal.removeEventListener("abort", cancel);
      proven(false);
      over = true;
      await link.ended?.().catch(() => undefined);
      await chain.catch(() => undefined);
      smooth = false;
      if (!signal.aborted) await fail(new Error(`slack: the socket did not open: ${errText(err).replaceAll(url, "<address>")}`));
      continue;
    }
    clearInterval(recheck);
    signal.removeEventListener("abort", cancel);
    proven(false);
    endedAt = Date.now();
    // Whatever ended it, the socket itself is closed and its name free before anything else: a connection left open would go on
    // receiving (and splitting) Slack's events, and a replacement under the same name would be refused.
    over = true;
    await ctx.stream.close(link.name).catch(() => undefined);
    const freed = await Promise.race([goneFrame, sleep(GONE_WAIT_MS)]);
    await Promise.all([chain, ...pending]).catch((err: unknown) => console.error(`slack: a socket mode frame (${link.name}) failed`, errText(err)));
    // Only after what was accepted is stored (it is routed by the app's row) is the app marked not receiving.
    await link.ended?.().catch(() => undefined);
    smooth = refresh && rejected === undefined && !missed;
    if (signal.aborted || stop) return;
    // A socket that may still be open never gets a second one beside it: the listen ends, and the lease keeper starts it again.
    if (!freed) throw new Error("the slack socket to replace did not close");
    if (rejected !== undefined) await fail(new Error(`slack: ${link.name}: ${rejected}`));
    else if (restart || refresh || (hello && Date.now() - started >= HEALTHY_MS)) {
      // A refresh Slack asked for, or a connection that lived, is replaced at once; one that dies young waits longer each time.
      flaps = 0;
      await sleep(REFRESH_MS);
    } else if (hello) await sleep(backoff(flaps++, { firstMs: REFRESH_MS, maxMs: BACKOFF_MAX_MS }));
    else await fail(new Error("slack: the socket closed before it said hello"));
  }
}
