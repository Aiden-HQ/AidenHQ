import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { GoogleApiError, type Google, GOOGLE } from "../src/client.ts";
import { gmailReads } from "../src/gmail.ts";

// gmail_search walks a mailbox page by page: each reply carries the token that continues it (even when a long page is cut short),
// a token only continues its own account's search, and a failed call is an error, never a row.

const IDS = ["m1", "m2", "m3", "m4", "m5"];
const PAGE = 2;

function setup(o: { fail?: GoogleApiError; subject?: string } = {}) {
  const asked: Record<string, unknown>[] = [];
  const g: Google = {
    api: { ...GOOGLE },
    get: async (schema, url, params) => {
      if (o.fail) throw o.fail;
      const u = String(url);
      const one = /messages\/([^/?]+)/.exec(u)?.[1];
      if (one) return schema.parse({ id: one, threadId: `t-${one}`, payload: { headers: [{ name: "Subject", value: o.subject ?? `s ${one}` }] } });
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

type Reply = { account: string; messages: { id: string }[]; next_page_token?: string };
const search = (c: ReturnType<typeof setup>["c"], args: Record<string, unknown>) => gmailReads.gmail_search!.run({ query: "in:inbox", max_results: PAGE, ...args }, c) as Promise<Reply>;

async function walk(c: ReturnType<typeof setup>["c"], max: number): Promise<string[]> {
  const seen: string[] = [];
  let token: string | undefined;
  for (let n = 0; n < 50; n++) {
    const r = await search(c, { max_results: max, account: "work", ...(token ? { page_token: token } : {}) });
    seen.push(...r.messages.map((m) => m.id));
    token = r.next_page_token;
    if (!token) return seen;
  }
  throw new Error("the walk did not end");
}

test("a mailbox is walked by page tokens until a reply has none", async () => {
  const { c, asked } = setup();
  expect(await walk(c, PAGE)).toEqual(IDS);
  expect(asked.map((a) => a.pageToken)).toEqual([undefined, "2", "4"]);
});

test("a page whose rows are long is cut short and its token continues at the next row, so no message is skipped", async () => {
  const { c } = setup({ subject: "x".repeat(4_000) });
  const one = await search(c, { max_results: 2 });
  expect(one.messages.map((m) => m.id)).toEqual(["m1"]);
  expect(one.next_page_token).toBe("m2:");
  expect(await walk(c, 2)).toEqual(IDS);
});

test("a continuation whose first unsent message left the page is refused, never resumed at a shifted row", async () => {
  const { c } = setup();
  await expect(search(c, { page_token: "gone:", account: "work" })).rejects.toThrow("start the search again");
});

test("a token continues only its own account's search", async () => {
  const { c } = setup();
  const first = await search(c, {});
  expect(first.account).toBe("work");
  await expect(search(c, { page_token: first.next_page_token })).rejects.toThrow("pass that account");
  await expect(search(c, { page_token: "2", account: "work" })).rejects.toThrow("not one this search gave");
});

test("a rate-limited or failed call throws instead of answering an empty or null page", async () => {
  const { c } = setup({ fail: new GoogleApiError("rate limited", 429) });
  await expect(search(c, {})).rejects.toThrow("rate limited");
});
