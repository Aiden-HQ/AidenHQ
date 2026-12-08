import { expect, it } from "bun:test";
import { createAccess, GitHubNeed, GitHubSignInChanged, MUTATIONS, needResult, withOwnerTrace, withWriteBudget, type Actor, type AppSource, type GitHubAccess } from "../src/client.js";
import { AppError } from "../src/github-app.js";
import { readNeed } from "@aidenhq/sdk/vendor/needs";
import type { Auth } from "@aidenhq/sdk/vendor/oauth";

const auth = (): Auth => {
  let state: "ok" | "expired" = "ok";
  return {
    headers: async () => ({ authorization: "Bearer gho_owner" }),
    refresh: async () => {},
    status: () => ({ state, since: "" }),
    mark: (s) => void (state = s),
    signedIn: () => true,
  };
};
/** A write's actor as the chooser picks it on acme/api (the owner, with no App): every write names one. */
const own = (a: GitHubAccess) => ({ rest: async (m: string, p: string, b?: unknown, o?: Parameters<Actor["rest"]>[3]) => (await a.actorFor({ repo: "acme/api" }, "issue")).rest(m, p, b, o) });
/** A fake App: `installs` by repo (lower case), each with its accepted permissions. */
const fakeApp = (installs: Record<string, Record<string, string>>, over: Partial<AppSource> = {}): AppSource => ({
  installed: async (repo) => (installs[repo.toLowerCase()] ? { id: 7, permissions: installs[repo.toLowerCase()]!, html_url: "https://github.com/settings/installations/7", account: repo.split("/")[0]! } : null),
  installedOn: async () => null,
  evict: () => {},
  token: async () => "ghs_app",
  identity: async () => ({ id: 3, slug: "acme-app", login: "acme-app[bot]", botId: 99 }),
  wrote: () => {},
  ...over,
});
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
/** A timer on a fake clock: `advance` sleeps and fires whatever came due, in order of due time. */
const fakeTime = () => {
  let clock = 1_000_000;
  const pending: { at: number; fire: () => void; cancelled: boolean }[] = [];
  return {
    now: () => clock,
    get at() { return clock; },
    timer: (ms: number, fire: () => void) => {
      const t = { at: clock + ms, fire, cancelled: false };
      pending.push(t);
      return () => void (t.cancelled = true);
    },
    async sleep(ms: number) {
      clock += ms;
      for (;;) {
        const due = pending.filter((t) => !t.cancelled && t.at <= clock).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        due.cancelled = true;
        // A real timer never throws into the caller that happens to be sleeping; a rejection goes through its promise.
        try { due.fire(); } catch { /* delivered by the promise the timer rejects */ }
      }
    },
  };
};

it("maps 403 X-GitHub-SSO to sso need", async () => {
  const url = "https://github.com/orgs/acme/sso?authorization_request=x";
  const access = createAccess({ auth: auth(), fetchImpl: async () => answer(403, { message: "Resource protected by organization SAML enforcement." }, { "x-github-sso": `required; url=${url}` }) });
  const err = await access.rest("GET", "/repos/acme/api/issues/1").catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need).toEqual({ cause: "sso", org: "acme", url });
  expect(err.ownerFixable).toBe(true);
  expect(access.status().problems).toEqual([{ org: "acme", cause: "sso", url }]);
});

it("background calls wait below the 20% reserve", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 60;
  const sent: { at: number; path: string }[] = [];
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u) => {
      sent.push({ at: clock, path: new URL(String(u)).pathname });
      return answer(200, {}, { "x-ratelimit-remaining": "999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "core" });
    },
  });
  await access.rest("GET", "/repos/acme/api");
  await access.rest("GET", "/repos/acme/api/pulls", undefined, { background: true });
  expect(sent[1]!.at).toBeGreaterThanOrEqual(reset * 1000);
  const before = clock;
  // Below the reserve again (the fake always answers 999), but interactive: sent at once.
  await access.rest("GET", "/repos/acme/api/issues/1");
  expect(sent[2]!.at).toBe(before);
});

it("the warehouse ingest (caller sync) holds at half the limit, so other background jobs still read above the 20% reserve", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 600;
  const sent: { at: number; path: string }[] = [];
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u) => (sent.push({ at: clock, path: new URL(String(u)).pathname }), answer(200, {}, { "x-ratelimit-remaining": "2000", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "core" })),
  });
  await access.rest("GET", "/repos/acme/api");
  await access.rest("GET", "/repos/acme/api/pulls", undefined, { background: true });
  expect(sent[1]!.at).toBe(1_000_000);
  await access.withCaller("sync", () => access.rest("GET", "/repos/acme/api/issues", undefined, { background: true }));
  expect(sent[2]!.at).toBeGreaterThanOrEqual(reset * 1000);
});

it("withReadDeadline: a read queued for a slot gives up at the deadline and is never sent", async () => {
  const t = fakeTime();
  const hang: (() => void)[] = [];
  let sent = 0;
  let full!: () => void, armed!: () => void;
  const allBusy = new Promise<void>((r) => (full = r)), deadlineSet = new Promise<void>((r) => (armed = r));
  const access = createAccess({
    auth: auth(), now: t.now, sleep: (ms) => t.sleep(ms),
    timer: (ms, fire) => { const cancel = t.timer(ms, fire); armed(); return cancel; },
    fetchImpl: async () => { if (++sent === 8) full(); await new Promise<void>((r) => hang.push(r)); return answer(200, {}); },
  });
  const busy = Array.from({ length: 8 }, (_, i) => access.rest("GET", `/repos/acme/api/pulls/${i}`, undefined, { background: true }));
  await allBusy;
  const queued = access.withReadDeadline(t.now() + 5_000, () => access.rest("GET", "/repos/acme/api/pulls/9", undefined, { background: true })).catch((e) => e);
  await deadlineSet;
  await t.sleep(5_000);
  expect(String((await queued).message)).toMatch(/deadline passed while this GitHub read waited for a slot/);
  hang.forEach((r) => r());
  await Promise.all(busy);
  expect(sent).toBe(8);
});

it("withReadDeadline: a background read below the reserve refuses at once as rate_limited instead of waiting past it", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 600;
  let sent = 0;
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async () => (sent++, answer(200, {}, { "x-ratelimit-remaining": "999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "core" })),
  });
  await access.rest("GET", "/repos/acme/api");
  const err = await access.withReadDeadline(clock + 50_000, () => access.rest("GET", "/repos/acme/api/pulls", undefined, { background: true })).catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need.cause).toBe("rate_limited");
  expect(sent).toBe(1);
  expect(clock).toBe(1_000_000);
});

it("a refused token is an expired need; the client sends nothing to the owner itself", async () => {
  const access = createAccess({ auth: auth(), fetchImpl: async () => answer(401, { message: "Bad credentials" }) });
  const err = await access.rest("GET", "/user").catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need).toEqual({ cause: "expired" });
  expect(access.connected()).toBe(false);
});

it("a 401 for a token another call already replaced is sent again with the new one", async () => {
  let n = 0;
  const a = { ...auth(), refused: async () => false, headers: async () => ({ authorization: `Bearer ${n++ === 0 ? "gho_old" : "gho_new"}` }) };
  const access = createAccess({ auth: a, fetchImpl: async (_u, init) => ((init?.headers as Record<string, string>).authorization!.endsWith("gho_old") ? answer(401, { message: "Bad credentials" }) : answer(200, { ok: true })) });
  expect((await access.rest("GET", "/repos/acme/api")).status).toBe(200);
  expect(a.status().state).toBe("ok");
});

it("a 401 after a different account signs in is not retried under the new account", async () => {
  // A private read goes out on the old account's token; a new account signs in while it is in flight, and the old token's 401 comes
  // back. Resending would return the new account's private data to the caller who asked under the old one.
  let n = 0;
  const a = {
    ...auth(),
    headers: async () => ({ authorization: `Bearer ${n === 0 ? "gho_old" : "gho_new"}` }),
    signInCount: () => n,
    refused: async () => false,
  };
  const sent: string[] = [];
  const access = createAccess({
    auth: a,
    fetchImpl: async (_u, init) => {
      const authz = String((init?.headers as Record<string, string>).authorization);
      sent.push(authz);
      if (authz.endsWith("gho_old")) { n = 1; return answer(401, { message: "Bad credentials" }); } // the new sign-in landed
      return answer(200, { private: true });
    },
  });
  const r = await access.rest("GET", "/repos/acme/private").catch((e) => e);
  // It fails with the old token's answer and sends nothing under the new account; the saved sign-in is not marked expired.
  expect(r.status).toBe(401);
  expect(sent.filter((t) => t.endsWith("gho_new"))).toHaveLength(0);
  expect(a.status().state).toBe("ok");
});

// A grant made before the sign-in asked for `workflow` (or with its box unticked) keeps its old scopes, so a push that touches
// `.github/workflows/` is refused outright: the board names the gap on its own row, with the one fix, before any push.
it("the workflow row reads working only when the sign-in's scopes cover workflow", () => {
  const scoped = (scope: string): Auth => ({ ...auth(), status: () => ({ state: "ok", since: "", scope }) });
  const row = (scope: string) => {
    const line = createAccess({ auth: scoped(scope) }).status().lines.find((l) => l.label === "Workflow files");
    return [line?.value, line?.state, line?.action?.label];
  };
  expect(row("repo, read:org, project")).toEqual(["needs permission", "warn", "Reconnect"]);
  expect(row("repo, read:org, workflow, project")).toEqual(["working", "ok", undefined]);
});

it("content-creating writes go one at a time, a second apart; reads are not paced", async () => {
  let clock = 1_000_000;
  const sent: { at: number; method: string }[] = [];
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async (_u, init) => {
      sent.push({ at: clock, method: String(init?.method) });
      clock += 50;
      return answer(201, {});
    },
  });
  await Promise.all([
    own(access).rest("POST", "/repos/acme/api/issues/1/comments", { body: "a" }),
    own(access).rest("POST", "/repos/acme/api/pulls/1/reviews", { body: "b" }),
    own(access).rest("POST", "/graphql", { query: MUTATIONS.DEQUEUE, variables: { id: "x" } }),
    access.rest("GET", "/repos/acme/api"),
  ]);
  const writes = sent.filter((s) => s.method === "POST");
  expect(writes).toHaveLength(3);
  expect(writes[1]!.at - (writes[0]!.at + 50)).toBeGreaterThanOrEqual(1000);
  expect(writes[2]!.at - (writes[1]!.at + 50)).toBeGreaterThanOrEqual(1000);
  // The read went out without waiting for the write queue's gaps.
  expect(sent.find((s) => s.method === "GET")!.at).toBeLessThan(writes[1]!.at);
});

it("a secondary-limit 403 pauses the queue (reads keep working), then retries the write", async () => {
  let clock = 1_000_000;
  const sent: { at: number; method: string }[] = [];
  let refused = 0;
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async (_u, init) => {
      sent.push({ at: clock, method: String(init?.method) });
      if (init?.method === "POST" && refused++ < 2) {
        return answer(403, { message: "You have exceeded a secondary rate limit and have been temporarily blocked from content creation." }, refused === 1 ? {} : { "retry-after": "10" });
      }
      return answer(200, {});
    },
  });
  const start = clock;
  const r = await own(access).rest("POST", "/repos/acme/api/pulls/1/reviews", { body: "x" });
  expect(r.status).toBe(200);
  const posts = sent.filter((s) => s.method === "POST");
  expect(posts).toHaveLength(3);
  expect(posts[1]!.at - start).toBeGreaterThanOrEqual(60_000);
  expect(posts[2]!.at - posts[1]!.at).toBeGreaterThanOrEqual(10_000);
  // A read during a block is not refused.
  await access.rest("GET", "/repos/acme/api");
});

it("a GraphQL rate limit at HTTP 200 is a typed need, and its Retry-After holds the identity's next calls", async () => {
  let clock = 1_000_000;
  const sent: { at: number; path: string }[] = [];
  let refused = false;
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u, init) => {
      sent.push({ at: clock, path: new URL(String(u)).pathname });
      if (!refused) {
        refused = true;
        return answer(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { "retry-after": "10" });
      }
      return answer(200, { data: { ok: true } });
    },
  });
  const start = clock;
  const err = await access.graphql("query", { org: "acme" }, { background: true }).catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need).toMatchObject({ cause: "rate_limited", until: new Date(start + 10_000).toISOString() });
  // The next read of the same identity waits out the window rather than going at once.
  const body = await access.graphql("query", { org: "acme" }, { background: true });
  expect(body.data).toEqual({ ok: true });
  expect(sent[1]!.at).toBeGreaterThanOrEqual(start + 10_000);
});

it("an exhausted GraphQL window holds GraphQL only: the identity's REST write still goes", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 3000;
  const sent: string[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u, init) => {
      const path = new URL(String(u)).pathname;
      sent.push(`${init?.method} ${path}`);
      if (path === "/graphql") return answer(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "graphql" });
      return answer(201, { number: 1 });
    },
  });
  const err = await access.graphql("query", {}, { background: true }).catch((e) => e);
  expect(err.need).toMatchObject({ cause: "rate_limited", until: new Date(reset * 1000).toISOString() });
  // The window blocks GraphQL itself ...
  const again = await access.graphql("query", {}).catch((e) => e);
  expect(again.need).toMatchObject({ cause: "rate_limited", until: new Date(reset * 1000).toISOString() });
  // ... and nothing else.
  await own(access).rest("POST", "/repos/acme/api/issues", { title: "t" });
  await access.rest("GET", "/repos/acme/api");
  expect(sent.filter((s) => s.startsWith("POST /repos"))).toHaveLength(1);
});

it("secondary-limit refusals of background searches never hold an interactive write, however many in a row", async () => {
  let clock = 1_000_000;
  const sent: string[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u, init) => {
      const path = new URL(String(u)).pathname;
      sent.push(`${init?.method} ${path}`);
      if (path.startsWith("/search/")) return answer(403, { message: "You have exceeded a secondary rate limit." });
      return answer(201, { number: 1 });
    },
  });
  for (let i = 0; i < 8; i++) {
    const err = await access.rest("GET", "/search/issues?q=x", undefined, { background: true }).catch((e) => e);
    expect(err.need).toMatchObject({ cause: "rate_limited" });
    // Search holds only its own window: it expires, then the next background pass is refused afresh.
    clock += 61_000;
  }
  // The escalated refusals left no write backoff: the write goes at once.
  const before = clock;
  await own(access).rest("POST", "/repos/acme/api/issues", { title: "t" });
  expect(clock).toBe(before);
  expect(sent.filter((s) => s.startsWith("POST"))).toHaveLength(1);
});

it("a search refusal still holds search itself until its window ends", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async () => (calls++, answer(403, { message: "You have exceeded a secondary rate limit." }, { "retry-after": "30" })),
  });
  const first = await access.rest("GET", "/search/issues?q=x").catch((e) => e);
  expect(first.need).toMatchObject({ cause: "rate_limited", until: new Date(clock + 30_000).toISOString() });
  const second = await access.rest("GET", "/search/issues?q=y").catch((e) => e);
  expect(second.need).toMatchObject({ cause: "rate_limited", until: new Date(clock + 30_000).toISOString() });
  expect(calls).toBe(1);
});

it("a GraphQL refusal with a short Retry-After still holds the resource through an exhausted quota's reset", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 3000;
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async () => answer(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { "retry-after": "60", "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "graphql" }),
  });
  const err = await access.graphql("query", {}).catch((e) => e);
  expect(err.need).toMatchObject({ until: new Date(reset * 1000).toISOString() });
});

it("a secondary refusal of a background REST read holds reads of its resource, never a write", async () => {
  let clock = 1_000_000;
  const sent: string[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u, init) => {
      sent.push(`${init?.method} ${new URL(String(u)).pathname}`);
      return init?.method === "GET" ? answer(403, { message: "You have exceeded a secondary rate limit." }, { "retry-after": "3000" }) : answer(201, { number: 1 });
    },
  });
  const err = await access.rest("GET", "/repos/acme/api/pulls", undefined, { background: true }).catch((e) => e);
  expect(err.need).toMatchObject({ cause: "rate_limited" });
  expect(sent).toHaveLength(1);
  await own(access).rest("POST", "/repos/acme/api/issues", { title: "t" });
  expect(sent.at(-1)).toBe("POST /repos/acme/api/issues");
  const again = await access.rest("GET", "/repos/acme/api/pulls").catch((e) => e);
  expect(again.need).toMatchObject({ cause: "rate_limited" });
  expect(sent).toHaveLength(2);
});

it("a GraphQL mutation's secondary refusal holds the identity's REST writes too", async () => {
  let clock = 1_000_000;
  const sent: string[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, sleep: async (ms) => void (clock += ms),
    fetchImpl: async (u) => {
      const path = new URL(String(u)).pathname;
      sent.push(path);
      return path === "/graphql" ? answer(200, { errors: [{ message: "You have exceeded a secondary rate limit." }] }, { "retry-after": "3000" }) : answer(201, { number: 1 });
    },
  });
  const err = await own(access).rest("POST", "/graphql", { query: MUTATIONS.DEQUEUE, variables: { id: "x" } }).catch((e) => e);
  expect(err.need).toMatchObject({ cause: "rate_limited", until: new Date(clock + 3_000_000).toISOString() });
  const write = await own(access).rest("POST", "/repos/acme/api/issues", { title: "t" }).catch((e) => e);
  expect(write.need).toMatchObject({ cause: "rate_limited" });
  expect(sent).toEqual(["/graphql"]);
});

it("a background write still sleeps out the reserve instead of failing", async () => {
  let clock = 1_000_000;
  const reset = Math.floor(clock / 1000) + 60;
  const sent: { at: number; method: string }[] = [];
  const access = createAccess({
    auth: auth(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetchImpl: async (_u, init) => {
      sent.push({ at: clock, method: String(init?.method) });
      return answer(200, {}, { "x-ratelimit-remaining": "1", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset + 60), "x-ratelimit-resource": "core" });
    },
  });
  await access.rest("GET", "/repos/acme/api");
  const before = clock;
  await own(access).rest("POST", "/repos/acme/api/issues", { title: "t" }, { background: true });
  const post = sent.find((s) => s.method === "POST")!;
  // Below the reserve, a background write waited for the reset rather than failing.
  expect(post.at).toBeGreaterThan(before);
  expect(post.at).toBeGreaterThanOrEqual((reset + 60) * 1000);
});

it("a call that works marks the sign-in ok (its state starts unknown after a restart)", async () => {
  const marked: string[] = [];
  const a = { ...auth(), mark: (s: "ok" | "expired") => void marked.push(s) };
  await createAccess({ auth: a, fetchImpl: async () => answer(200, {}) }).rest("GET", "/repos/acme/api");
  expect(marked).toEqual(["ok"]);
});

const forbidden = (extensions: Record<string, unknown>, message: string) => answer(200, { data: { organization: { projectsV2: { nodes: [null] } } }, errors: [{ type: "FORBIDDEN", path: ["organization", "projectsV2", "nodes", 0], extensions, message }] });

it("maps a GraphQL FORBIDDEN from an OAuth-restricted org to a restricted need that keeps GitHub's full words", async () => {
  const message = `Although you appear to have the correct authorization credentials, the \`acme\` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited. ${"x".repeat(300)}`;
  const access = createAccess({ auth: auth(), clientId: "cid", fetchImpl: async () => forbidden({ saml_failure: false, ip_allow_list_failure: false }, message) });
  const err = await access.graphql("query", { org: "acme" }, { background: true }).catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need).toEqual({ cause: "restricted", org: "acme", url: "https://github.com/settings/connections/applications/cid", message });
  expect(err.message).toContain(message);
  expect(access.status().problems).toEqual([{ org: "acme", cause: "restricted", url: "https://github.com/settings/connections/applications/cid", message }]);
});

it("maps a GraphQL FORBIDDEN flagged saml_failure to an sso need, and leaves an IP allow list failure an ordinary error", async () => {
  const sso = createAccess({ auth: auth(), fetchImpl: async () => forbidden({ saml_failure: true }, "Resource protected by organization SAML enforcement.") });
  expect((await sso.graphql("q", { org: "acme" }).catch((e) => e)).need).toMatchObject({ cause: "sso", org: "acme", url: "https://github.com/orgs/acme/sso" });
  const ip = createAccess({ auth: auth(), fetchImpl: async () => forbidden({ ip_allow_list_failure: true }, "Although you appear to have the correct authorization credentials, the org has an IP allow list") });
  const body = await ip.graphql("q", { org: "acme" });
  expect(body.errors).toHaveLength(1);
  expect(ip.status().problems).toEqual([]);
});

it("a search 422's sso warning survives a public GraphQL read in the same org, and expires on its TTL", async () => {
  let clock = 1_000_000;
  let search = true;
  const cleared: string[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, onOrgOk: (org) => void cleared.push(org),
    fetchImpl: async (u) => {
      if (String(u).includes("/search/issues")) {
        return search
          ? answer(422, { message: "Validation Failed", errors: [{ message: "Access to the requested organization (acme) is blocked by SAML single sign-on." }] })
          : answer(200, { total_count: 0, items: [] });
      }
      return answer(200, { data: { organization: { projectsV2: { nodes: [] } } } });
    },
  });
  const searchErr = await access.rest("GET", "/search/issues?q=org%3Aacme+is%3Aissue").catch((e) => e);
  expect(searchErr.need).toMatchObject({ cause: "sso", org: "acme", url: "https://github.com/orgs/acme/sso" });
  // A public project read answers while SSO still filters search: it neither clears the warning nor reports the org ok.
  await access.graphql("query($org: String!) { organization(login: $org) { projectsV2(first: 1) { nodes { id } } } }", { org: "acme" });
  expect(access.status().problems).toEqual([{ org: "acme", cause: "sso", url: "https://github.com/orgs/acme/sso", message: expect.stringContaining("blocked by SAML single sign-on") }]);
  expect(cleared).toEqual([]);
  // A search that works again (after authorization) is not proof either: the warning is left to its TTL.
  search = false;
  await access.rest("GET", "/search/issues?q=org%3Aacme+is%3Aissue");
  expect(access.status().problems).toHaveLength(1);
  clock += 2 * 60 * 60_000 + 1;
  expect(access.status().problems).toEqual([]);
});

it("a GraphQL refusal's warning is still cleared by the org's GraphQL answer that works", async () => {
  let graphql = true;
  const access = createAccess({ auth: auth(), fetchImpl: async () => (graphql ? forbidden({ saml_failure: true }, "Resource protected by organization SAML enforcement.") : answer(200, { data: { organization: { id: "o" } } })) });
  expect((await access.graphql("q", { org: "acme" }).catch((e) => e)).need).toMatchObject({ cause: "sso", org: "acme" });
  expect(access.status().problems).toHaveLength(1);
  graphql = false;
  await access.graphql("q", { org: "acme" });
  expect(access.status().problems).toEqual([]);
});

it("a GET answered 304 returns the kept body, is free, and is counted as a 304", async () => {
  let clock = 1_000_000;
  const seen: (string | null)[] = [];
  const logs: { msg: string; f: Record<string, unknown> }[] = [];
  const access = createAccess({
    auth: auth(), now: () => clock, log: (msg, f) => void logs.push({ msg, f }),
    fetchImpl: async (_u, init) => {
      const tag = new Headers(init?.headers).get("if-none-match");
      seen.push(tag);
      return tag === '"v1"' ? new Response(null, { status: 304, headers: { etag: '"v1"', "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "2000" } }) : answer(200, { title: "first" }, { etag: '"v1"' });
    },
  });
  const a = await access.withCaller("code-review", () => access.rest("GET", "/repos/acme/api/pulls/1"));
  const b = await access.withCaller("code-review", () => access.rest("GET", "/repos/acme/api/pulls/1"));
  expect(seen).toEqual([null, '"v1"']);
  expect(a.body).toEqual({ title: "first" });
  expect(b).toMatchObject({ status: 200, body: { title: "first" } });
  expect(b.body).not.toBe(a.body); // parsed afresh: no caller shares an object
  // The feed's own ETag bypasses the cache and gets GitHub's 304 itself.
  expect((await access.rest("GET", "/repos/acme/api/pulls/1", undefined, { etag: '"v1"', caller: "feed" })).status).toBe(304);
  clock += 3_600_000;
  await access.rest("GET", "/repos/acme/api/pulls/1");
  expect(logs.find((l) => l.msg === "github calls this hour")?.f.calls).toEqual({ "code-review owner 200": 1, "code-review owner 304": 1, "feed owner 304": 1 });
});

it("a read answered 502 once is sent again after a backoff and resolves with the 200 body", async () => {
  const time = fakeTime();
  let n = 0;
  const sent: number[] = [];
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep,
    fetchImpl: async () => {
      sent.push(time.at);
      return n++ === 0 ? answer(502, { message: "Bad Gateway" }) : answer(200, { title: "api" });
    },
  });
  const start = time.at;
  const r = await access.rest("GET", "/repos/acme/api");
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ title: "api" });
  expect(sent).toHaveLength(2);
  // The second attempt slept a backoff, at least half the 250 ms base.
  expect(sent[1]! - start).toBeGreaterThanOrEqual(125);
});

it("a read answered 502 every time is sent three times in all, then rejects with the status", async () => {
  const time = fakeTime();
  let fetches = 0;
  const logs: string[] = [];
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep, log: (msg) => void logs.push(msg),
    fetchImpl: async () => (fetches++, answer(502, { message: "Bad Gateway" })),
  });
  const err = await access.graphql("query", { org: "acme" }, { background: true }).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toContain("502");
  expect(fetches).toBe(3);
  expect(logs.some((m) => /retries exhausted/.test(m))).toBe(true);
});

it("a read whose deadline leaves no room for a backoff is sent again at once, without sleeping", async () => {
  const time = fakeTime();
  let n = 0;
  const sent: number[] = [];
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep,
    fetchImpl: async () => (sent.push(time.at), n++ === 0 ? answer(502, { message: "Bad Gateway" }) : answer(200, { title: "api" })),
  });
  const start = time.at;
  const r = await access.graphql("query", { org: "acme" }, { background: true, deadline: start + 5_000 });
  expect(r).toEqual({ title: "api" });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(start); // the retry went without a backoff sleep
});

it("a read that keeps answering 502 past a deadline with no room for a backoff still rejects with 502", async () => {
  const time = fakeTime();
  let fetches = 0;
  const logs: string[] = [];
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep, log: (msg) => void logs.push(msg),
    fetchImpl: async () => (fetches++, answer(502, { message: "Bad Gateway" })),
  });
  const start = time.at;
  const err = await access.graphql("query", { org: "acme" }, { background: true, deadline: start + 5_000 }).catch((e) => e);
  expect(err.message).toContain("502");
  expect(fetches).toBe(3); // the immediate retries still count against READ_ATTEMPTS
  expect(time.at).toBe(start); // no backoff sleep: no retry could fit it
  expect(logs.filter((m) => /trying again without backoff/.test(m))).toHaveLength(2);
});

it("a 502's immediate retry is still refused once the caller's hard read deadline has passed", async () => {
  const time = fakeTime();
  let fetches = 0;
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep,
    // The 502 comes back after the caller stopped waiting (withReadDeadline).
    fetchImpl: async () => { fetches++; time.sleep(6_000); return answer(502, { message: "Bad Gateway" }); },
  });
  const start = time.at;
  const err = await access.withReadDeadline(start + 5_000, () => access.rest("GET", "/repos/acme/api/pulls", undefined, { background: true })).catch((e) => e);
  expect(String((err as Error).message)).toMatch(/deadline passed before this GitHub read was sent/);
  expect(fetches).toBe(1); // the immediate retry was never sent after the hard deadline
});

it("a non-idempotent write answered 502 is not retried: it may already have landed", async () => {
  const time = fakeTime();
  let fetches = 0;
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep,
    fetchImpl: async () => (fetches++, answer(502, { message: "Bad Gateway" })),
  });
  const r = await own(access).rest("POST", "/repos/acme/api/issues/1/comments", { body: "hi" });
  expect(r.status).toBe(502);
  expect(fetches).toBe(1);
});

it("a read's 502 is not retried once a different account has signed in during the backoff", async () => {
  const time = fakeTime();
  let n = 0;
  let fetches = 0;
  const a = { ...auth(), headers: async () => ({ authorization: `Bearer ${n === 0 ? "gho_old" : "gho_new"}` }), signInCount: () => n };
  const access = createAccess({
    auth: a, now: time.now,
    // The backoff's sleep is where the new sign-in lands.
    sleep: async (ms) => { await time.sleep(ms); n = 1; },
    fetchImpl: async () => {
      fetches++;
      return n === 0 ? answer(502, { message: "Bad Gateway" }) : answer(200, { private: "the new account's" });
    },
  });
  const err = await access.graphql("query", { org: "acme" }, { background: true }).catch((e) => e);
  expect(err.message).toContain("502");
  expect(fetches).toBe(1);
});

it("a read refuses a retry when the rate-limit wait admission still needs would pass the deadline", async () => {
  const time = fakeTime();
  let fetches = 0;
  // The 502's own answer says the GraphQL budget is spent until this reset: the retry would have to wait it out before it could be sent.
  const reset = String(Math.ceil(time.at / 1000) + 120);
  const access = createAccess({
    auth: auth(), now: time.now, sleep: time.sleep,
    fetchImpl: async () => (fetches++, answer(502, { message: "Bad Gateway" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset, "x-ratelimit-resource": "graphql" })),
  });
  const start = time.at;
  // Room for the backoff and one attempt (30 s), not for the 120 s admission wait in front of it.
  const err = await access.graphql("query", { org: "acme" }, { background: true, deadline: start + 60_000 }).catch((e) => e);
  expect(err.message).toContain("502");
  expect(fetches).toBe(1);
  expect(time.at).toBe(start); // refused at once: neither the backoff nor the admission wait was slept
});

it("a read's 502 retry refused because another account signed in during admission is a typed identity change", async () => {
  const time = fakeTime();
  let n = 0;
  let fetches = 0;
  const a = { ...auth(), headers: async () => ({ authorization: `Bearer ${n === 0 ? "gho_old" : "gho_new"}` }), signInCount: () => n };
  const reset = String(Math.ceil(time.at / 1000) + 60);
  const access = createAccess({
    auth: a, now: time.now,
    // The short backoff sleep is not where it lands: the admission wait in front of the retry is.
    sleep: async (ms) => { await time.sleep(ms); if (ms > 2_000) n = 1; },
    fetchImpl: async () => {
      fetches++;
      return n === 0
        ? answer(502, { message: "Bad Gateway" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset, "x-ratelimit-resource": "graphql" })
        : answer(200, { private: "the new account's" });
    },
  });
  const err = await access.graphql("query", { org: "acme" }, { background: true }).catch((e) => e);
  expect(err).toBeInstanceOf(GitHubSignInChanged);
  expect((err as GitHubSignInChanged).signInChanged).toBe(true);
  expect(fetches).toBe(1); // nothing sent, or returned, under the new account
});

it("repo reads go as the App where its installation holds the permission; a write goes as the actor the chooser picks", async () => {
  const sent: string[] = [];
  const access = createAccess({
    auth: auth(), app: fakeApp({ "acme/api": { metadata: "read", pull_requests: "write", issues: "read" } }),
    fetchImpl: async (u, init) => {
      sent.push(`${init?.method} ${new URL(String(u)).pathname} ${new Headers(init?.headers).get("authorization")}`);
      return answer(200, {});
    },
  });
  await access.rest("GET", "/repos/acme/api/pulls/1");
  await (await access.actorFor({ repo: "acme/api" }, "issue")).rest("POST", "/repos/acme/api/issues/1/comments", { body: "hi" }); // issues is read only
  await (await access.actorFor({ repo: "acme/api" }, "pr")).rest("POST", "/repos/acme/api/pulls/1/reviews", { body: "hi" });
  await access.rest("GET", "/repos/acme/api/actions/runs/5"); // the installation lacks actions
  await access.rest("GET", "/repos/other/repo/pulls/1"); // not installed there
  await access.rest("GET", "/orgs/acme/repos"); // not a repo read
  expect(sent).toEqual([
    "GET /repos/acme/api/pulls/1 Bearer ghs_app",
    "POST /repos/acme/api/issues/1/comments Bearer gho_owner",
    "POST /repos/acme/api/pulls/1/reviews Bearer ghs_app",
    "GET /repos/acme/api/actions/runs/5 Bearer gho_owner",
    "GET /repos/other/repo/pulls/1 Bearer gho_owner",
    "GET /orgs/acme/repos Bearer gho_owner",
  ]);
});

it("the chooser: the App only where installed with every permission the op needs, else the owner; a broken App throws", async () => {
  const sent: string[] = [];
  const fetchImpl = async (u: string | URL | Request, init?: RequestInit) => (sent.push(`${new URL(String(u)).pathname} ${new Headers(init?.headers).get("authorization")}`), answer(200, {}));
  const access = createAccess({ auth: auth(), fetchImpl, app: fakeApp({ "acme/api": { contents: "write", workflows: "write", pull_requests: "read" }, "acme/web": { contents: "write" } }) });
  const push = await access.actorFor({ repo: "acme/api" }, "push");
  expect(push).toMatchObject({ kind: "app", key: "app:7", botId: 99 });
  expect(await push.gitToken()).toBe("ghs_app");
  expect((await push.identity()).login).toBe("acme-app[bot]");
  expect((await access.actorFor({ repo: "acme/web" }, "push")).kind).toBe("owner"); // no workflows accepted there
  expect((await access.actorFor({ repo: "acme/api" }, "pr")).kind).toBe("owner"); // pull requests at read only
  expect((await access.actorFor({ repo: "acme/other" }, "push")).kind).toBe("owner"); // not installed
  expect((await access.actorFor({ org: "acme" }, "create_repo")).kind).toBe("owner"); // never the App's
  expect((await access.actorFor({ repo: "acme/api" }, "push")).key).toBe("app:7");
  // A broken App (its key, a suspension, GitHub's outage) throws, and the owner is never asked instead.
  const broken = createAccess({ auth: auth(), fetchImpl, app: fakeApp({}, { installed: async () => { throw new AppError("the GitHub App: couldn't look up its installation (GitHub said 401)"); } }) });
  const err = await broken.actorFor({ repo: "acme/api" }, "issue").catch((e) => e);
  expect(err).toBeInstanceOf(GitHubNeed);
  expect(err.need.cause).toBe("app_broken");
  expect(err.status).toBeUndefined(); // a local fault (a key, a suspension) has no GitHub status: never retried as an outage
  expect(sent).toEqual([]);
  // GitHub's own 5xx on the App lookup is transient: app_broken, but with the status so the kernel retries instead of holding.
  const outage = createAccess({ auth: auth(), fetchImpl, app: fakeApp({}, { installed: async () => { throw new AppError("the GitHub App: couldn't look up its installation (GitHub said 503)", 503); } }) });
  const down = await outage.actorFor({ repo: "acme/api" }, "issue").catch((e) => e);
  expect(down).toBeInstanceOf(GitHubNeed);
  expect(down.need.cause).toBe("app_broken");
  expect(down.status).toBe(503);
});

it("a write names its actor; a mutation outside the registry is refused; a refused App call throws and evicts, never retried as the owner", async () => {
  const sent: string[] = [];
  const evicted: string[] = [];
  const access = createAccess({
    auth: auth(), app: fakeApp({ "acme/api": { issues: "write", checks: "read" } }, { evict: (t) => void evicted.push(t) }),
    fetchImpl: async (_u, init) => {
      const who = String(new Headers(init?.headers).get("authorization"));
      sent.push(who);
      return who === "Bearer ghs_app" ? answer(403, { message: "Resource not accessible by integration" }) : answer(200, {});
    },
  });
  await expect(access.rest("POST", "/repos/acme/api/issues/1/comments", { body: "hi" })).rejects.toThrow(/names no actor/);
  await expect(access.graphql("mutation { deleteRepository }", {})).rejects.toThrow(/names no actor/);
  const owner = await access.actorFor({ repo: "acme/other" }, "issue");
  await expect(owner.graphql("mutation { deleteRepository }", {})).rejects.toThrow(/registered/);
  const app = await access.actorFor({ repo: "acme/api" }, "issue");
  const err = await app.rest("POST", "/repos/acme/api/issues/1/comments", { body: "hi" }).catch((e) => e);
  expect(err.need).toMatchObject({ cause: "app_refused", target: "acme/api" });
  // A read the App is refused is the same error: no owner read behind it.
  expect((await access.rest("GET", "/repos/acme/api/commits/abc/check-runs").catch((e) => e)).need.cause).toBe("app_refused");
  expect(sent).toEqual(["Bearer ghs_app", "Bearer ghs_app"]);
  expect(evicted).toEqual(["acme/api", "acme/api"]);
});

it("a 401 whose refresh races a new sign-in is not retried under the new account", async () => {
  // The 401 starts a refresh; a different account signs in while it runs. The retry would carry the new account's token, and its
  // answer (private data included) would reach the caller who asked under the old one, so the 401 stays the answer.
  let n = 0;
  const a = {
    ...auth(),
    headers: async () => ({ authorization: `Bearer ${n === 0 ? "gho_old" : "gho_new"}` }),
    refresh: async () => void (n = 1),
    signInCount: () => n,
    refused: async () => true,
  };
  const sent: string[] = [];
  const access = createAccess({
    auth: a,
    fetchImpl: async (_u, init) => {
      sent.push(String((init?.headers as Record<string, string>).authorization));
      return answer(401, { message: "Bad credentials" });
    },
  });
  const r = await access.rest("GET", "/repos/acme/private").catch((e) => e);
  expect(r.status).toBe(401);
  expect(sent.filter((t) => t.endsWith("gho_new"))).toHaveLength(0);
});
