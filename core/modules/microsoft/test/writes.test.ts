import { expect, test } from "bun:test";
import { NeedsAuthorization, Refused, type HostApi } from "@aidenhq/core-sdk";
import { GraphError, GRAPH } from "../src/graph.ts";
import { microsoft } from "../src/main.ts";

// The module's plan boundary: a permanent Graph answer (or a lapsed sign-in) is the module's own refusal, so a
// subscription records it instead of retrying the batch forever; a transient fault stays thrown.
const update = microsoft(GRAPH).plans!.microsoft_365!.calendar_update_event!;

const ctx = (answer: { status: number; body?: string; headers?: Record<string, string> } | Error): HostApi =>
  ({
    call: { id: "c1", signal: new AbortController().signal, deadline: () => Date.now() + 10_000 },
    http: {
      fetch: async () => {
        if (answer instanceof Error) throw answer;
        return { status: answer.status, headers: answer.headers ?? {}, body: answer.body ?? JSON.stringify({ error: { message: "nope" } }) };
      },
    },
  }) as unknown as HostApi;

const plan = (answer: { status: number; body?: string; headers?: Record<string, string> } | Error) => Promise.resolve(update({ id: "ev1", description: "new" }, ctx(answer)));

test("a permanent Graph refusal during planning is the module's own refusal", async () => {
  for (const status of [401, 403, 404, 410]) {
    const err = await plan({ status }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(Refused);
    expect(err instanceof Error ? err.message : "").toContain(String(status));
  }
  const expired = await plan(new NeedsAuthorization({ cause: "expired", message: "the Microsoft 365 sign-in lapsed" })).then(() => undefined, (e: unknown) => e);
  expect(expired).toBeInstanceOf(Refused);
  expect(expired instanceof Error ? expired.message : "").toContain("sign-in lapsed");
});

test("a transient vendor fault during planning stays thrown for the kernel to retry", async () => {
  for (const status of [408, 429, 500, 503]) {
    const err = await plan({ status }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect(err).not.toBeInstanceOf(Refused);
  }
  const offline = await plan(new Error("getaddrinfo EAI_AGAIN graph.microsoft.com")).then(() => undefined, (e: unknown) => e);
  expect(offline).toBeInstanceOf(Error);
  expect(offline).not.toBeInstanceOf(Refused);
});

test("a Graph 403 throttle during planning stays thrown, while a permission 403 is the module's refusal", async () => {
  const answer = (code: string, headers?: Record<string, string>) => ({
    status: 403,
    ...(headers ? { headers } : {}),
    body: JSON.stringify({ error: { code, message: "slow down" } }),
  });
  for (const code of ["ApplicationThrottled", "UserThrottled", "TenantThrottled", "TooManyRequests"]) {
    const err = await plan(answer(code)).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect(err).not.toBeInstanceOf(Refused);
  }
  // A Retry-After names a wait even without a throttle code.
  const wait = await plan(answer("Forbidden", { "Retry-After": "30" })).then(() => undefined, (e: unknown) => e);
  expect(wait).toBeInstanceOf(GraphError);
  expect(wait).not.toBeInstanceOf(Refused);
  const denied = await plan(answer("Authorization_RequestDenied")).then(() => undefined, (e: unknown) => e);
  expect(denied).toBeInstanceOf(Refused);
});
