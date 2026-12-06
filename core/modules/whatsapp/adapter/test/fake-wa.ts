// A fake `wa`: the child process the service talks to over JSON lines, scripted by the test through the environment.
//   FAKE_EVENTS  a JSON array of events {event, data}; each is sent with a seq and waits (1.5 s) for its ack before the next
//   FAKE_LOG     a file the child appends to: {"ack": seq} for each ack it gets, {"call": name, "args": {...}} for each request
//   FAKE_FAIL    a call name that answers ok:false (code "refused")
// It answers `me` and `group_create`, and `ok` to every other call. Run as `bun test/fake-wa.ts` (openWa's bin and args).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (o: unknown) => appendFileSync(process.env.FAKE_LOG!, `${JSON.stringify(o)}\n`);
const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const acks = new Set<number>();
const waiting = new Map<number, () => void>();

const onLine = (line: string) => {
  const m = JSON.parse(line);
  if (m.call === "ack") {
    acks.add(m.args.seq);
    log({ ack: m.args.seq });
    waiting.get(m.args.seq)?.();
    return;
  }
  log({ call: m.call, args: m.args });
  if (m.call === process.env.FAKE_FAIL) return out({ id: m.id, ok: false, error: { code: "refused", message: "no" } });
  const result = m.call === "me" ? { jid: "111@s.whatsapp.net", lid: "222@lid", phone: "111", push_name: "Owner" } : m.call === "group_create" ? { jid: "999-1@g.us" } : {};
  out({ id: m.id, ok: true, result });
};
void (async () => {
  for await (const line of createInterface({ input: process.stdin })) onLine(line);
})();

let seq = 0;
for (const e of JSON.parse(process.env.FAKE_EVENTS ?? "[]")) {
  const s = ++seq;
  out({ ...e, seq: s });
  await new Promise<void>((resolve) => {
    waiting.set(s, resolve);
    setTimeout(resolve, 1500);
  });
}
// Stay up like a connected client until the service closes us.
process.on("SIGTERM", () => process.exit(0));
setInterval(() => undefined, 1000);
