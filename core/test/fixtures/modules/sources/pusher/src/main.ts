import { defineModule, type HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

const decl = {
  name: "pushed",
  tables: [{ name: "message", key: ["channel_id", "ts"], cols: { channel_id: "text", ts: "text", text: "text" }, announce: { kind: "message", resource: "channel_id" }, requiredBy: ["pusher"] }],
  cursor: "time",
  historyDays: 0,
  everyMs: 60_000,
};

// The payload names its account, channel and message, as a vendor's would.
function webhook(input: unknown) {
  const env = isMap(input) && isMap(input.envelope) ? input.envelope : {};
  const p = isMap(env.payload) ? env.payload : {};
  return { account: str(p.account), scope: str(p.channel), items: [{ at: new Date().toISOString(), table: "message", row: { channel_id: str(p.channel), ts: str(p.ts), text: str(p.text) } }] };
}

const message = (account: string, ts: string) => ({ type: "events", payload: { account, channel: "c1", ts, text: `message ${ts}` } });

// Pushes one message for its own account, one naming another and one malformed envelope, waits to be cancelled, then
// pushes once more. The test reads what the kernel committed.
async function listen(_input: unknown, ctx: HostApi) {
  const account = ctx.call.bound?.account ?? "";
  const outcomes: unknown[] = [];
  const attempt = async (env: unknown) => {
    try {
      outcomes.push(await ctx.host("sources.push" as string, env));
    } catch (err) {
      outcomes.push({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  await attempt(message(account, "1"));
  await attempt(message("someone-else", "2"));
  await attempt({ type: "events", payload: { account, channel: "c1", ts: "x" }, extra: true });
  await new Promise((r) => ctx.call.signal.addEventListener("abort", r, { once: true }));
  await attempt(message(account, "3"));
  return outcomes;
}

export default defineModule({
  ops: {
    source: (rest, input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl, listen: true };
      if (op === "scopes") return [];
      if (op === "webhook") return webhook(input);
      if (op === "listen") return listen(input, ctx);
      throw new Error(`no op ${op}`);
    },
  },
});
