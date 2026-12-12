import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { closeSignin, setup, tokenFile } from "../signin-world.ts";

// A vendor's token endpoint during an outage: 502, 503, 504 or no answer is retried a few times and then reads
// "<vendor> is unavailable"; a 429 and a 4xx refusal are one attempt and unchanged, and the sign-in never lapses.

afterEach(closeSignin);

// A connected sign-in whose saved token has run out (or has `left` ms to run), ready for a refresh the vendor may not answer.
async function expired(o: { left?: number; token_endpoint?: string; vendor?: Parameters<typeof setup>[0] } = {}) {
  const s = await setup({ kernelCredentials: true, ...o.vendor });
  const issued = s.v.seed();
  await s.w.host.credentials.put("sgn-dyn", "default", { access_token: issued.access_token, refresh_token: issued.refresh_token, client_id: "client-test", token_endpoint: o.token_endpoint ?? `${s.v.base}/token`, expires_at: Date.now() + (o.left ?? -1) });
  const saved = readFileSync(tokenFile(s.w, "sgn-dyn", "default"), "utf8");
  // What a caller sees of one attempt: the credential, nothing (a refusal), or the error it was thrown.
  const attempt = () => s.w.host.credentials.get("sgn-dyn").then((c) => (c ? { token: c.value } : { refused: true }), (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
  return { s, saved, attempt };
}

// The token endpoint's replies to a refresh, each as one row: what the caller gets, and how many tries it took.
const unavailable = (why: string) => ({ error: `Sign-in vendor is unavailable: its token endpoint ${why}` });
const replies: { reply: string; cfg: Record<string, unknown>; vendor?: Parameters<typeof setup>[0]; out: unknown; tries: number }[] = [
  { reply: "a 502 twice and then a 200 returns a token", cfg: { failRefresh: 2 }, out: { token: "at-2" }, tries: 3 },
  { reply: "a persistent 502 names the vendor after three tries", cfg: { failRefresh: 99 }, out: unavailable("answered 502 after 3 tries"), tries: 3 },
  { reply: "a 429 is one attempt, and the sign-in could not be renewed", cfg: { rateLimit: true }, out: { error: "Sign-in vendor could not renew its sign-in: the token endpoint answered 429" }, tries: 1 },
  { reply: "a 400 invalid_grant is a refusal after one attempt", cfg: { revoked: true }, out: { refused: true }, tries: 1 },
  // A single-use refresh token may have rotated on the attempt that 502'd, so the refusal after it is not proof of a dead grant.
  { reply: "a refusal after an ambiguous 502 reads as unavailable, never refused", cfg: { failThenRefuse: true, revoked: true }, out: unavailable("refused after a retry (invalid_grant: Token has been expired or revoked)"), tries: 2 },
  { reply: "the same with the refusal answered as HTTP 200 and an error", cfg: { failThenRefuse: true, revoked: true }, vendor: { revoked200: true }, out: unavailable("refused after a retry (invalid_grant: Token has been expired or revoked)"), tries: 2 },
];

test.each(replies)("$reply", async ({ cfg, vendor, out, tries }) => {
  const { s, saved, attempt } = await expired(vendor ? { vendor } : {});
  Object.assign(s.v.cfg, cfg);
  expect(await attempt()).toEqual(out as never);
  expect(s.v.stats.refresh).toBe(tries);
  // Only a plain refusal ends the sign-in; every other reply leaves the saved grant and the connected status for the next refresh.
  const refused = typeof out === "object" && out !== null && "refused" in out;
  expect(await s.status("sgn-dyn")).toMatchObject({ status: refused ? "needs_connect" : "connected" });
  if (!refused && "error" in (out as object)) expect(readFileSync(tokenFile(s.w, "sgn-dyn", "default"), "utf8")).toBe(saved);
});

test("a token endpoint that never answers reads did not answer", async () => {
  // Not an address the policy lets through, so every try fails without an answer.
  const { attempt } = await expired({ token_endpoint: "http://127.0.0.1:1/token" });
  expect(await attempt()).toEqual(unavailable("did not answer after 3 tries"));
});

// A token still inside the 60 s refresh-ahead window but not yet run out keeps serving through an outage: one attempt,
// then the stored token, so a caller's deadline is not spent on retries the token does not need.
test("a proactive refresh of an unexpired token makes one attempt, then keeps serving it", async () => {
  const { s, attempt } = await expired({ left: 30_000 });
  s.v.cfg.failRefresh = 99;
  expect(await attempt()).toEqual({ token: expect.stringMatching(/^at-/) });
  expect(s.v.stats.refresh).toBe(1);
});

// A read of a connection whose sign-in cannot be renewed carries the outage sentence, not the connect hint.
test("a read carries the outage sentence, not the connect hint", async () => {
  const { s } = await expired();
  s.v.cfg.failRefresh = 99;
  const ref = { ws: s.w.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
  const r = await s.w.host.tools.read(ref, { connection: "sgn-dyn", tool: "ping", args: {} });
  expect(r).toMatchObject({ kind: "failed", error: expect.stringContaining("Sign-in vendor is unavailable: its token endpoint answered 502 after 3 tries") });
  expect(JSON.stringify(r)).not.toContain("connect it in Settings");
});
