import { expect, test } from "bun:test";
import { Refused, type HostApi } from "@aidenhq/core-sdk";
import { GITHUB, HttpError } from "../src/client.ts";
import { github } from "../src/main.ts";
import { RateLimitedRead, Rates } from "../src/rate.ts";

// The module's plan boundary: a permanent GitHub answer (or a refused sign-in) is the module's own refusal, so a
// subscription records it instead of retrying the batch forever. An App token the host forgot for the next read, and a
// transient status or network fault, stay thrown.
const mod = github(GITHUB, new Rates());
const product = mod.plans!.github!.github_product_issue!;
const create = mod.plans!.github!.github_issue_create!;

const EVIDENCE = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };
const REPORT = { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "Still restarts.", evidence: EVIDENCE, comments_on: "#6" };

const ctx = (answer: { status: number; body?: string; app?: string; headers?: Record<string, string> } | Error): HostApi =>
  ({
    call: { id: "c1", signal: new AbortController().signal, deadline: () => Date.now() + 10_000, effectKey: "effect-1" },
    host: async (fn: string) => (fn === "settings.read" ? { github_product_repo: { value: "acme/product" }, github_owner_terms: { value: [] } } : {}),
    http: {
      fetch: async () => {
        if (answer instanceof Error) throw answer;
        return { status: answer.status, headers: answer.headers ?? {}, body: answer.body ?? JSON.stringify({ message: "nope" }), ...(answer.app ? { app: answer.app } : {}) };
      },
    },
  }) as unknown as HostApi;

const errOf = (p: Promise<unknown> | unknown) => Promise.resolve(p).then(() => undefined, (e: unknown) => e);

test("a permanent GitHub answer during planning is the module's own refusal; an App token the host drops and a transient fault stay thrown", async () => {
  for (const status of [401, 403, 404]) {
    const err = await errOf(product(REPORT, ctx({ status })));
    expect(err).toBeInstanceOf(Refused);
    expect(err instanceof Error ? err.message : "").toContain(String(status));
  }
  // The install App's refused token is forgotten for the next read to mint again: retrying clears it.
  const app = await errOf(product(REPORT, ctx({ status: 401, app: "12345" })));
  expect(app).toBeInstanceOf(HttpError);
  expect(app).not.toBeInstanceOf(Refused);
  for (const status of [408, 500, 503]) {
    const err = await errOf(product(REPORT, ctx({ status })));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(Refused);
  }
  const limited = await errOf(product(REPORT, ctx({ status: 429 })));
  expect(limited).not.toBeInstanceOf(Refused);
  const offline = await errOf(product(REPORT, ctx(new Error("getaddrinfo EAI_AGAIN api.github.com"))));
  expect(offline).toBeInstanceOf(Error);
  expect(offline).not.toBeInstanceOf(Refused);
}, 30_000);

test("a GraphQL read GitHub permanently refuses is the module's own refusal, while a server fault stays transient", async () => {
  const args = { title: "Issue", body: "Body", project: "https://github.com/orgs/acme/projects/9" };
  const table = [
    { status: 403, body: { message: "Forbidden" }, refused: true },
    { status: 503, body: { message: "Server Error" }, refused: false },
    { status: 200, body: { data: { organization: { projectV2: null } }, errors: [{ type: "FORBIDDEN", message: "nope" }] }, refused: true },
    { status: 200, body: { data: { organization: { projectV2: null } }, errors: [{ type: "SERVICE_UNAVAILABLE", message: "try later" }] }, refused: false },
  ];
  for (const c of table) {
    const err = await errOf(create(args, ctx({ status: c.status, body: JSON.stringify(c.body) })));
    expect(err instanceof Error).toBe(true);
    expect(err instanceof Refused).toBe(c.refused);
  }
}, 30_000);

test("a GitHub 403 rate limit stays a retryable fault before it can become the module's refusal", async () => {
  const args = { title: "Issue", body: "Body", project: "https://github.com/orgs/acme/projects/9" };
  // GraphQL's secondary rate limit arrives as a 403 with a retry-after and its words.
  const gql = await errOf(create(args, ctx({ status: 403, headers: { "retry-after": "30" }, body: JSON.stringify({ message: "You have exceeded a secondary rate limit." }) })));
  expect(gql).toBeInstanceOf(RateLimitedRead);
  expect(gql).not.toBeInstanceOf(Refused);
  // A REST read whose budget is spent stays rate limited too, not a Refused.
  const rest = await errOf(product(REPORT, ctx({ status: 403, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) }, body: JSON.stringify({ message: "API rate limit exceeded" }) })));
  expect(rest).toBeInstanceOf(RateLimitedRead);
  expect(rest).not.toBeInstanceOf(Refused);
}, 30_000);
