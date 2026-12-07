import { readSetting, z, type HostApi } from "@aidenhq/core-sdk";
import { isObj, str } from "./map.ts";
import { bot, HOLD_SECONDS } from "./live.ts";

// Slack's Socket Mode as the source's `listen`: the kernel holds one lease per signed-in account, runs this under it, and
// answers each `sources.push` only after the delivery committed. The frames are the Events API's, slash commands' and
// interactive payloads' own bodies, so `webhook` (src/source.ts) maps them exactly as the signed HTTP route's: its ids
// (`channel:ts`, `command:<trigger>`, `action:<trigger>`) make a redelivered envelope one event.
//
// Only one connection per app-level token: a second consumer splits Slack's events between the two. The token belongs to the
// bot's workspace, so only the account `webhook` would bind a delivery to opens it; every other account's listen waits.

const APP_VAULT_NAME = "slack_live_app_token";
const API = "https://slack.com/api/apps.connections.open";
// Waiting for the owner to configure it (the setting, the bot, the app-level token) or for this account to be the one.
const IDLE_MS = 30_000;
// The wait after a failed open or a connection that never said hello: legacy's 30 s doubling to 5 min.
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 300_000;
// A routine refresh (`disconnect`) reconnects at once; a connection that Slack closed and that had lived a minute does too.
// One that dies young without a `disconnect` waits 1 s, then 2 s, doubling to 5 min, so a flapping path never hammers Slack.
const REFRESH_MS = 1_000;
const HEALTHY_MS = 60_000;
// While connected, whether this account is still the one that holds the socket is asked this often.
const RECHECK_MS = 30_000;
// How long Slack gets to close the socket after saying `disconnect`.
const CLOSE_WAIT_MS = 30_000;

const Frame = z.looseObject({ type: z.string().optional(), envelope_id: z.string().optional(), payload: z.unknown().optional(), reason: z.string().optional(), num_connections: z.number().optional() });
// What the host hands over for the socket's end.
const Closed = z.object({ closed: z.string() });
const ENVELOPES = new Map([["events_api", "ordered"], ["slash_commands", "own"], ["interactive", "own"]]);

const NOT_SET = `secret ${APP_VAULT_NAME} is not set`;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

// Slack's ticket to one connection: the address carries it, so it appears in no message of ours.
async function openAddress(ctx: HostApi): Promise<string> {
  const res = await ctx.http.fetch({ url: API, method: "POST", secret: APP_VAULT_NAME });
  if (res.status === 429) throw new Retry(`slack: apps.connections.open is rate limited`, (Number(res.headers["retry-after"]) || BACKOFF_MIN_MS / 1000) * 1000);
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

class Retry extends Error {
  readonly afterMs: number;
  constructor(message: string, afterMs: number) {
    super(message);
    this.afterMs = afterMs;
  }
}

export const CLAIM = `insert into mod_slack.socket_holder (team, account, beat_at)
  select $1, $2, now() where exists (select 1 from mod_slack.teams where team = $1 and account = $2)
  on conflict (team) do update set account = excluded.account, beat_at = now()
  where mod_slack.socket_holder.account = excluded.account or mod_slack.socket_holder.beat_at < now() - interval '${HOLD_SECONDS} seconds'`;

// Whether this account's listen holds the app's socket now (and keeps it so): socket mode is chosen, the bot is installed and
// this account is signed in to the bot's workspace and no other sign-in of it has a live claim. Claiming and renewing are one statement, so two listens (in
// any runtime) never both hold it; a holder that stopped is replaced once its beat is old.
async function mine(ctx: HostApi, account: string): Promise<boolean> {
  if ((await readSetting(ctx, "slack_events")) !== "socket") return false;
  const home = await bot(ctx);
  if (home === undefined) return false;
  return (await ctx.db.query(CLAIM, [home, account])).rowCount === 1;
}

export async function listen(at: { account: string; position: string | null }, ctx: HostApi): Promise<void> {
  const signal = ctx.call.signal;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => (clearTimeout(t), signal.removeEventListener("abort", done), resolve());
      const t = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  let backoff = BACKOFF_MIN_MS;
  let flaps = 0;
  let told = false;
  const fail = async (err: unknown) => {
    console.error(`slack: socket mode of account ${at.account} could not run (retrying)`, errText(err));
    await sleep(err instanceof Retry ? err.afterMs : backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  };

  try {
    while (!signal.aborted) {
      let url: string;
      try {
        // Asked again before every connection: the setting, the bot and the account's mapping may all change while it waits.
        if (!(await mine(ctx, at.account))) {
          await sleep(IDLE_MS);
          continue;
        }
        url = await openAddress(ctx);
      } catch (err) {
        // No app-level token pasted yet is waiting, not a fault: but the owner is told, since the bot token alone looks complete.
        if (err instanceof Error && err.message === NOT_SET) {
          if (!told) await ctx.notify("Slack's live events are waiting for the app-level token: in your Slack app's Basic Information, App-Level Tokens, add one with the scope connections:write and paste it in the Slack bot setup.", { key: "slack-app-token-missing", kind: "info" }).then(() => (told = true), () => undefined);
          await sleep(IDLE_MS);
        } else await fail(err);
        continue;
      }

      // Frames are handled in order, each only after the one before; the socket's end is the host's `{ closed }` frame.
      let chain: Promise<void> = Promise.resolve();
      const pending = new Set<Promise<void>>();
      let ended: (why: string) => void = () => undefined;
      const closed = new Promise<string>((resolve) => (ended = resolve));
      let hello = false;
      let refresh = false;
      let stuck = false;
      let moved = false;
      const started = Date.now();

      const ack = async (envelopeId: string) => {
        // A lost ack is Slack's redelivery, which stores nothing twice.
        await ctx.stream.send({ envelope_id: envelopeId }).catch((err: unknown) => console.error("slack: a socket mode ack was not sent", errText(err)));
      };
      // The delivery's own push: `true` once it is stored, or refused for good (another workspace's installation).
      const store = async (type: string, payload: unknown): Promise<boolean> => {
        let answer: unknown;
        try {
          answer = await ctx.host("sources.push", { type, payload });
        } catch (err) {
          // The host refused the push (a lost lease, a closed call): nothing was stored.
          answer = { why: errText(err) };
        }
        if (z.object({ committed: z.literal(true) }).safeParse(answer).success) return true;
        // A payload for another workspace's installation is never ours: acking it ends Slack's retries.
        if (z.object({ code: z.literal("installation") }).safeParse(answer).success) return true;
        console.error(`slack: a ${type} delivery was not stored`, errText(isObj(answer) ? answer.why : ""));
        return false;
      };

      const onFrame = (raw: unknown) => {
        const end = Closed.safeParse(raw);
        if (end.success) return void chain.then(() => ended(end.data.closed));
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
          backoff = BACKOFF_MIN_MS;
          // Slack splits events among the connections of one app-level token: a second one (another instance, an old
          // process) halves what this one sees.
          if ((frame.num_connections ?? 1) > 1) console.error(`slack: ${frame.num_connections} Socket Mode connections hold this app-level token: Slack splits its events between them, so some never reach this instance. Stop the other consumer.`);
          return;
        }
        if (type === "disconnect") {
          // Slack closes the socket itself shortly; a new address is asked for once it has.
          refresh = true;
          const wait = setTimeout(() => ((stuck = true), ended("slack did not close the socket it asked to replace")), CLOSE_WAIT_MS);
          void closed.then(() => clearTimeout(wait));
          return;
        }
        if (!ENVELOPES.has(type) || !frame.envelope_id) return;
        const envelopeId = frame.envelope_id;
        // Stored before it is acked, for every kind: a push that did not commit leaves the envelope unacked, so Slack sends
        // it again. Events keep their order; a command or a press, which Slack wants answered within 3 s, never waits behind them.
        const deliver = async () => {
          if (await store(type, frame.payload)) await ack(envelopeId);
        };
        if (ENVELOPES.get(type) === "ordered") chain = chain.then(deliver);
        else {
          const own = deliver().finally(() => pending.delete(own));
          pending.add(own);
        }
      };

      // Another sign-in to the bot's workspace may become the one deliveries are bound to (a reconcile learns the team again):
      // this socket then ends, so the app-level token never has two consumers for long.
      const recheck = setInterval(() => {
        void mine(ctx, at.account).then(
          (still) => {
            if (!still && !moved) ((moved = true), ended("this account no longer holds the socket"));
          },
          // A lookup that failed says nothing: the socket stays.
          () => undefined,
        );
      }, RECHECK_MS);
      const cancel = () => ended("cancelled");
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await ctx.stream.open({ url, kind: "websocket" }, onFrame);
        await closed;
      } catch (err) {
        // The socket did not open; the address is single-use, so the next try asks Slack for a new one.
        clearInterval(recheck);
        signal.removeEventListener("abort", cancel);
        await chain.catch(() => undefined);
        if (!signal.aborted) await fail(new Error(`slack: the socket did not open: ${errText(err).replaceAll(url, "<address>")}`));
        continue;
      }
      clearInterval(recheck);
      signal.removeEventListener("abort", cancel);
      await Promise.all([chain, ...pending]).catch((err: unknown) => console.error("slack: a socket mode frame failed", errText(err)));
      if (signal.aborted) return;
      // Ending the listen closes the socket this call still holds; the keeper starts it again, and it waits there.
      if (moved) return;
      // The listen ends, and the lease keeper starts it again; the call's end closes the socket it still holds.
      if (stuck) throw new Error("slack did not close the socket it asked to replace");
      // A refresh Slack asked for, or a connection that lived, is replaced at once; one that dies young waits longer each time.
      if (refresh || (hello && Date.now() - started >= HEALTHY_MS)) {
        flaps = 0;
        await sleep(REFRESH_MS);
      } else if (hello) await sleep(Math.min(REFRESH_MS * 2 ** flaps++, BACKOFF_MAX_MS));
      else await fail(new Error("slack: the socket closed before it said hello"));
    }
  } finally {
    // Gives the claim back at once where it can; a call that already ended leaves it to age out.
    await ctx.db.query("delete from mod_slack.socket_holder where account = $1", [at.account]).catch(() => undefined);
  }
}
