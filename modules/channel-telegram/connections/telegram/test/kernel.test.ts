// The owner policy on the real kernel client: a decision the kernel couldn't take is answered in words and keeps its token for
// the owner's retry; an owner message the kernel refused throws to the caller (a KernelError, so the poll can classify it).
import { expect, it } from "bun:test";
import { KernelError } from "@aidenhq/sdk/kernel-client";
import { decideCard, decidedText } from "../src/approvals.js";
import { kernelClient } from "../src/kernel.js";
import { openStore } from "../src/store.js";

const answering = (statuses: number[], seen: string[] = []) =>
  (async (url: string | URL | Request) => {
    seen.push(String(url));
    const status = statuses.shift()!;
    const body = status === 200 ? { id: "card-1", identifier: "WOR-1", sentence: "Push WOR-1.", state: "approved" } : { error: { message: "no" } };
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;

it("a decide answered 502 says try again and keeps the token; the next tap decides", async () => {
  const store = openStore(":memory:");
  store.setKv("tok:card-1", JSON.stringify({ approve: "ta", reject: "tr", identifier: "WOR-1", replaced: false }));
  const kernel = kernelClient("http://kernel", "tok", () => {}, answering([502, 200]));

  const first = await decideCard(kernel, store, "card-1", "approve", "owner");
  expect(decidedText(first, "approve")).toBe("Not approved: couldn't reach the approval service (the kernel said 502); try again, or decide it on the board.");
  expect(store.getKv("tok:card-1")).not.toBe("");

  const second = await decideCard(kernel, store, "card-1", "approve", "owner");
  expect(second).toEqual({ ok: true, id: "card-1", identifier: "WOR-1", sentence: "Push WOR-1.", state: "approved" });
  expect(store.getKv("tok:card-1")).toBe("");
});

it("an owner message answered 503 throws to the caller", async () => {
  const kernel = kernelClient("http://kernel", "tok", () => {}, answering([503]));
  const err = await kernel.ownerMessage({ sender: "owner", text: "hi" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(KernelError);
  expect((err as KernelError).status).toBe(503);
});
