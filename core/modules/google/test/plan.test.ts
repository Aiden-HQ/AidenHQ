import { expect, test } from "bun:test";
import { NeedsAuthorization, Refused, type HostApi } from "@aidenhq/core-sdk";
import { GoogleApiError, GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// The module's plan boundary: a permanent Google answer (or a lapsed sign-in) is the module's own refusal, so a
// subscription records it instead of retrying the batch forever; a transient fault stays thrown.
const update = google(GOOGLE).plans!.google_workspace!.calendar_update_event!;

const ctx = (answer: { status: number; body?: string } | Error): HostApi =>
  ({
    call: { id: "c1", signal: new AbortController().signal, deadline: () => Date.now() + 10_000 },
    http: {
      fetch: async () => {
        if (answer instanceof Error) throw answer;
        return { status: answer.status, headers: {}, body: answer.body ?? JSON.stringify({ error: { message: "nope" } }) };
      },
    },
  }) as unknown as HostApi;

const plan = (answer: { status: number; body?: string } | Error) => Promise.resolve(update({ id: "ev1", description: "new", send_updates: "none" }, ctx(answer)));

test("a permanent Google refusal during planning is the module's own refusal", async () => {
  for (const status of [401, 403, 404, 410]) {
    const err = await plan({ status }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(Refused);
    expect(err instanceof Error ? err.message : "").toContain(String(status));
  }
  const expired = await plan(new NeedsAuthorization({ cause: "expired", message: "the Google sign-in lapsed" })).then(() => undefined, (e: unknown) => e);
  expect(expired).toBeInstanceOf(Refused);
  expect(expired instanceof Error ? expired.message : "").toContain("sign-in lapsed");
});

test("a transient vendor fault during planning stays thrown for the kernel to retry", async () => {
  for (const status of [408, 429, 500, 503]) {
    const err = await plan({ status }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).not.toBeInstanceOf(Refused);
  }
  const offline = await plan(new Error("getaddrinfo EAI_AGAIN www.googleapis.com")).then(() => undefined, (e: unknown) => e);
  expect(offline).toBeInstanceOf(Error);
  expect(offline).not.toBeInstanceOf(Refused);
});
