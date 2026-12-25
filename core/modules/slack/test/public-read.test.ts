import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { channelReadPublic } from "../src/public-read.ts";

// The representative's shared facts: a public channel of the bot's own workspace, and nothing else. Only a call the kernel
// made for someone the owner's agent serves reaches it.

const channels: Record<string, Record<string, unknown>> = {
  C0PUBLIC1: { id: "C0PUBLIC1", name: "launch", is_channel: true, is_private: false, context_team_id: "T1" },
  C0PRIVAT1: { id: "C0PRIVAT1", name: "board", is_channel: true, is_private: true, context_team_id: "T1" },
  C0SHARED1: { id: "C0SHARED1", name: "partner", is_channel: true, is_private: false, is_ext_shared: true, context_team_id: "T1" },
};
const fetched: string[] = [];
const ctxOf = (outside: boolean, who = "slack:T1") =>
  ({
    call: outside ? { outside: { policy: "p", principal: { subject: { issuer: who, id: "U1" }, team: who !== "slack:Tguest" } } } : {},
    http: {
      fetch: async ({ url }: { url: string }) => {
        const u = new URL(url);
        const method = u.pathname.slice("/api/".length);
        fetched.push(method);
        const body =
          method === "auth.test"
            ? { ok: true, team_id: "T1", user_id: "UBOT" }
            : method === "conversations.info"
              ? { ok: true, channel: channels[u.searchParams.get("channel") ?? ""] }
              : { ok: true, messages: [{ ts: "1.1", user: "U1", text: "shipping friday", blocks: [{ secret: true }] }] };
        return { status: 200, headers: {}, body: JSON.stringify(body) };
      },
    },
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
    host: async () => ({}),
  }) as unknown as HostApi;

test("a public channel of the workspace is read, with only who, when and what", async () => {
  expect(await channelReadPublic({ channel: "C0PUBLIC1" }, ctxOf(true))).toEqual({ channel: "C0PUBLIC1", name: "launch", messages: [{ ts: "1.1", user: "U1", text: "shipping friday" }] });
});

test("a private or shared channel, another workspace's asker, or a call that serves no one, is refused", async () => {
  await expect(channelReadPublic({ channel: "C0PRIVAT1" }, ctxOf(true))).rejects.toThrow(/not_public/);
  await expect(channelReadPublic({ channel: "C0SHARED1" }, ctxOf(true))).rejects.toThrow(/not_public/);
  await expect(channelReadPublic({ channel: "D0DIRECT1" }, ctxOf(true))).rejects.toThrow(/public channel id/);
  // Someone of another workspace, or not a verified member, reads nothing.
  await expect(channelReadPublic({ channel: "C0PUBLIC1" }, ctxOf(true, "slack:T2"))).rejects.toThrow(/not_member/);
  await expect(channelReadPublic({ channel: "C0PUBLIC1" }, ctxOf(true, "slack:Tguest"))).rejects.toThrow(/not_member/);
  fetched.length = 0;
  await expect(channelReadPublic({ channel: "C0PUBLIC1" }, ctxOf(false))).rejects.toThrow(/serves/);
  expect(fetched).toEqual([]);
});
