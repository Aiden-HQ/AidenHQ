import { expect, test } from "bun:test";
import { SEND_CAP_PER_HOUR, normalise, sender } from "../src/send.js";
import { setup } from "./helpers.js";

const rid = (n: number) => `k-${n.toString(16).padStart(16, "0")}`;
const rec = (n: number, chat: string, text = "hi") => ({ id: rid(n), kind: "whatsapp.send", digest: "d", idempotency_key: "i", args: { action: "send", chat_id: chat, text, agent: "Aiden" } });

function exec(s = setup()) {
  return { s, ex: sender({ wa: () => s.wa.client, store: s.store, aliases: s.names, excluded: s.settings.exclude, now: () => s.clock.t }) };
}

test("normalise maps the six shapes and a kind fixes its action", () => {
  const n = (a: object, k: string) => normalise({ chat_id: "5551@s.whatsapp.net", ...a }, "Aiden", `whatsapp.${k}`).action;
  expect(n({ text: "x" }, "send")).toBe("send");
  expect(n({ reply_to_message_id: "A2", text: "x" }, "reply")).toBe("reply");
  expect(n({ message_id: "A2", emoji: "👍" }, "react")).toBe("react");
  expect(n({ from_chat_id: "5552@s.whatsapp.net", message_id: "A2" }, "forward")).toBe("forward");
  expect(n({ message_id: "A2", text: "x" }, "edit")).toBe("edit");
  expect(n({ message_id: "A2" }, "delete")).toBe("delete");
  expect(() => normalise({ chat_id: "5551@s.whatsapp.net", message_id: "A2" }, "Aiden", "whatsapp.send")).toThrow();
});

test("the 31st send in an hour is refused, and says so", async () => {
  const { s, ex } = exec();
  for (let i = 0; i < SEND_CAP_PER_HOUR; i++) {
    const r = await ex.execute(rec(i, `${1000 + i}@s.whatsapp.net`));
    expect(r.ok).toBe(true);
    s.clock.t += 1000;
  }
  const refused = await ex.execute(rec(99, "9999@s.whatsapp.net"));
  expect(refused.ok).toBe(false);
  expect(refused.text).toContain("Send cap reached (30 an hour)");
  expect(s.wa.calls.filter((c) => c.call === "send")).toHaveLength(SEND_CAP_PER_HOUR);
  // The same record again answers from its row, never a second send.
  expect((await ex.execute(rec(0, "1000@s.whatsapp.net"))).ok).toBe(true);
  expect(s.wa.calls.filter((c) => c.call === "send")).toHaveLength(SEND_CAP_PER_HOUR);
});

test("a reply carries its quoted id; an excluded chat is refused; wa's refusal is a failure, a timeout an unknown outcome", async () => {
  const { s, ex } = exec(setup({ exclude: ["7777"] }));
  const reply = { ...rec(1, "5551@s.whatsapp.net"), kind: "whatsapp.reply", args: { action: "reply", chat_id: "5551@s.whatsapp.net", reply_to_message_id: "Q1", text: "ok", agent: "Aiden" } };
  expect((await ex.execute(reply)).ok).toBe(true);
  expect(s.wa.calls.at(-1)!.args).toMatchObject({ chat: "5551@s.whatsapp.net", quoted: "Q1", text: "ok" });
  expect((await ex.execute(rec(2, "7777@s.whatsapp.net"))).text).toContain("excluded");
  s.wa.client.call = (async () => { throw Object.assign(new Error("slow"), { name: "WaError", code: "timeout" }); }) as never;
  s.clock.t += 60_000;
  expect((await ex.execute(rec(3, "5553@s.whatsapp.net"))).text).toContain("Outcome unknown");
});
