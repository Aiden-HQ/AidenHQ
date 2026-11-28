// Slack as a transport of the owner's router: an approval card is declined (off), so the router tries the next channel.
import { expect, it } from "bun:test";
import { transportSend } from "../src/send.js";

it("answers off for an approval card, without posting to Slack", async () => {
  const real = globalThis.fetch;
  let posted = 0;
  globalThis.fetch = (async () => { posted++; return new Response('{"ok":true}'); }) as unknown as typeof fetch;
  try {
    const cfg = { botToken: "xoxb-test", ownerId: "U1" };
    expect(await transportSend(cfg, { kind: "decision", text: "Approval needed · WOR-2: Push x.", card: { id: "k-0123456789abcdef" } })).toEqual({ sent: false, off: true });
    expect(posted).toBe(0);
  } finally {
    globalThis.fetch = real;
  }
});

it("the push test's answer says Slack carries messages, not approval cards", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"ok":true}')) as unknown as typeof fetch;
  try {
    const cfg = { botToken: "xoxb-test", ownerId: "U1" };
    const r = await transportSend(cfg, { kind: "decision", text: "Test from AidenHQ: this is how messages from AidenHQ reach you.", inert: ["Looks good", "Not now"] });
    expect(r.sent).toBe(true);
    expect(r.note).toContain("approval cards");
    // An ordinary message carries no note: it says nothing about approvals.
    expect(await transportSend(cfg, { kind: "fyi", text: "Done." })).toEqual({ sent: true });
  } finally {
    globalThis.fetch = real;
  }
});
