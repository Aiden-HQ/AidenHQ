import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { GoogleApiError, type Google, GOOGLE } from "../src/client.ts";
import { gmailReads } from "../src/gmail.ts";

// gmail_search walks a mailbox page by page: each reply carries the token that continues it, and a failed call is an error, never a row.

const IDS = ["m1", "m2", "m3", "m4", "m5"];
const PAGE = 2;

function setup(fail?: GoogleApiError) {
  const asked: Record<string, unknown>[] = [];
  const g: Google = {
    api: { ...GOOGLE },
    get: async (schema, url, params) => {
      if (fail) throw fail;
      const u = String(url);
      const one = /messages\/([^/?]+)/.exec(u)?.[1];
      if (one) return schema.parse({ id: one, threadId: `t-${one}`, payload: { headers: [{ name: "Subject", value: `s ${one}` }] } });
      asked.push({ ...params });
      const from = Number(params?.pageToken ?? 0);
      const next = from + PAGE;
      return schema.parse({ messages: IDS.slice(from, next).map((id) => ({ id })), ...(next < IDS.length ? { nextPageToken: String(next) } : {}) });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  return { asked, c: { g, ctx: { call: { bound: { account: "work" } } } as unknown as HostApi, zone: async () => "UTC", owner: async () => "work@corp.com" } };
}

type Reply = { messages: { id: string }[]; next_page_token?: string };
const search = (c: ReturnType<typeof setup>["c"], args: Record<string, unknown>) => gmailReads.gmail_search!.run({ query: "in:inbox", max_results: PAGE, ...args }, c) as Promise<Reply>;

test("a mailbox is walked by page tokens until a reply has none", async () => {
  const { c, asked } = setup();
  const seen: string[] = [];
  let token: string | undefined;
  do {
    const r = await search(c, token ? { page_token: token } : {});
    seen.push(...r.messages.map((m) => m.id));
    token = r.next_page_token;
  } while (token);
  expect(seen).toEqual(IDS);
  expect(asked.map((a) => a.pageToken)).toEqual([undefined, "2", "4"]);
});

test("a rate-limited or failed call throws instead of answering an empty or null page", async () => {
  const { c } = setup(new GoogleApiError("rate limited", 429));
  await expect(search(c, {})).rejects.toThrow("rate limited");
});
