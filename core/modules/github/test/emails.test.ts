import { expect, test } from "bun:test";
import { githubSource } from "../src/source.ts";
import { Rates } from "../src/rate.ts";
import { config, fakeGithub } from "./fake-github.ts";

// People's emails (legacy syncEmails): the profile's address, else this person's own latest commit's; a round ends and waits a week.
// Where a fetch reads from: the scope's token cursor.
const cursor = (at: string) => ({ token: at });

test("the emails scope finds each person's real address, skips the gone and the reused login, and rests a week after a round", async () => {
  const gh = fakeGithub();
  let now = Date.parse("2026-12-01T12:00:00Z");
  const asked: string[] = [];
  const people = [{ user_id: "1", handle: "ada" }, { user_id: "2", handle: "bob" }, { user_id: "3", handle: "gone" }, { user_id: "4", handle: "moved" }, { user_id: "5", handle: "quiet" }];
  const source = githubSource({ http: gh.http, now: () => now, config: { ...config({ orgs: ["Acme"] }), noEmail: async (after) => (asked.push(after), people.filter((p) => Number(p.user_id) > Number(after))) } });
  expect((await source.scopes("default")).map((s) => s.scope)).toContain("emails:acme");
  expect(await source.start("emails:acme", "now")).toEqual({ kind: "token", token: "" });
  gh.set("/users/ada", { id: 1, email: "Ada@Example.test" });
  gh.set("/users/bob", { id: 2, email: null });
  gh.set("/users/moved", { id: 99, email: "someone@example.test" });
  gh.set("/users/quiet", { id: 5, email: null });
  // Gone, or refused to this sign-in: each is skipped and the round goes on.
  gh.failures.push((req) => (new URL(req.url).pathname === "/users/gone" ? { status: 404, headers: {}, body: "{}" } : undefined));
  gh.failures.push((req) => (new URL(req.url).pathname === "/users/moved" ? { status: 403, headers: {}, body: "{}" } : undefined));
  gh.serve("/search/commits", (u) => {
    const q = u.searchParams.get("q") ?? "";
    // GitHub lists everyone's commits for an author it can't resolve: only bob's own commit counts.
    return q.includes("author:bob") ? { items: [{ author: { login: "eve" }, commit: { author: { email: "eve@example.test" } } }, { author: { login: "Bob" }, commit: { author: { email: "bob@example.test" } } }] } : { items: [{ author: { login: "quiet" }, commit: { author: { email: "1+quiet@users.noreply.github.com" } } }] };
  });
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(r.page.items.map((i) => ("row" in i ? i.row : null))).toEqual([{ user_id: "1", email: "ada@example.test" }, { user_id: "2", email: "bob@example.test" }]);
  expect(r.page.next).toEqual({ kind: "token", ...cursor("done:2026-12-01T12:00:00.000Z") });
  expect(asked).toEqual(["0"]);
  // Within the week nothing is read; after it, a new round starts from the first id.
  now += 24 * 3_600_000;
  const rest = await source.fetch("emails:acme", cursor("done:2026-12-01T12:00:00.000Z"), "live", {});
  expect("page" in rest && rest.page.items).toEqual([]);
  expect(asked).toEqual(["0"]);
  now += 7 * 24 * 3_600_000;
  await source.fetch("emails:acme", cursor("done:2026-12-01T12:00:00.000Z"), "live", {});
  expect(asked).toEqual(["0", "0"]);
  // Mid-round, the next batch reads after its place.
  await source.fetch("emails:acme", cursor("after:3"), "live", {});
  expect(asked.at(-1)).toBe("3");
});

test("a rate limit mid-pass keeps the people already found and resumes after them, so the round gets past it", async () => {
  const gh = fakeGithub();
  const now = Date.parse("2026-12-01T12:00:00Z");
  const people = [{ user_id: "1", handle: "ada" }, { user_id: "2", handle: "bob" }, { user_id: "3", handle: "cy" }];
  const source = githubSource({ http: gh.http, now: () => now, config: { ...config({ orgs: ["acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  gh.set("/users/ada", { id: 1, email: "ada@example.test" });
  gh.set("/users/bob", { id: 2, email: null });
  gh.set("/users/cy", { id: 3, email: "cy@example.test" });
  // GitHub's secondary limit on commit search refuses bob's lookup.
  gh.failures.push((req) => (new URL(req.url).pathname === "/search/commits" ? { status: 403, headers: { "retry-after": "45" }, body: JSON.stringify({ message: "You have exceeded a secondary rate limit." }) } : undefined));
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(r.page.items.map((i) => ("row" in i ? i.row : null))).toEqual([{ user_id: "1", email: "ada@example.test" }]);
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:1") });
  expect(r.page.retryAfterMs).toBe(45_000);
  // Not done: the walk resumes after the wait rather than waiting for the next cadence.
  expect(r.page.done).toBe(false);
  // Limited before anyone was finished: nothing to keep, so it is the ordinary rate-limited pass.
  const none = await source.fetch("emails:acme", cursor("after:1"), "live", {});
  expect(none).toEqual({ rateLimited: { retryAfterMs: 45_000 } });
});

test("the emails scope spends at most GitHub's per-minute search budget in a pass and resumes at its place", async () => {
  const gh = fakeGithub();
  let now = Date.parse("2026-12-01T12:00:00Z");
  // 35 people with no public email: each needs a commit search, more than the 30 a minute GitHub's search API allows.
  const people = Array.from({ length: 35 }, (_, i) => ({ user_id: String(i + 1), handle: `u${i + 1}` }));
  let searches = 0;
  const source = githubSource({ http: gh.http, now: () => now, config: { ...config({ orgs: ["Acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  for (const p of people) gh.set(`/users/${p.handle}`, { id: Number(p.user_id), email: null });
  gh.serve("/search/commits", () => {
    searches += 1;
    return { items: [] };
  });
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(searches).toBe(30);
  // The round stops at its place, not at the batch's, so the next pass spends the rest of the list.
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:30") });
  expect(r.page.items).toEqual([]);
  now += 15 * 60_000;
  const rest = await source.fetch("emails:acme", cursor("after:30"), "live", {});
  if (!("page" in rest)) throw new Error(JSON.stringify(rest));
  expect(searches).toBe(35);
  expect(rest.page.next).toEqual({ kind: "token", ...cursor("done:2026-12-01T12:15:00.000Z") });
});

test("a commit search the client retries spends the pass's searches too and is left for the next pass", async () => {
  const gh = fakeGithub();
  const now = Date.parse("2026-12-01T12:00:00Z");
  // 30 people with no public email: the 30th search is the last the pass may send, and its first attempt fails at GitHub's edge.
  const people = Array.from({ length: 30 }, (_, i) => ({ user_id: String(i + 1), handle: `u${i + 1}` }));
  // Every search sent, so the retry the client would make counts as the attempt it is.
  let searches = 0;
  const http = async (req: Parameters<typeof gh.http>[0]) => {
    if (new URL(req.url).pathname === "/search/commits") searches += 1;
    return gh.http(req);
  };
  const source = githubSource({ http, now: () => now, config: { ...config({ orgs: ["Acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  for (const p of people) gh.set(`/users/${p.handle}`, { id: Number(p.user_id), email: null });
  gh.serve("/search/commits", (u) => ({ items: [{ author: { login: u.searchParams.get("q")?.match(/author:(\S+)/)?.[1] ?? "" }, commit: { author: { email: "found@example.test" } } }] }));
  // The 30th person's search is sent, fails 502, and the retry the client would make is refused: the cap counts attempts.
  let failed = false;
  gh.failures.push((req) => {
    if (failed || new URL(req.url).pathname !== "/search/commits" || !decodeURIComponent(req.url).includes("author:u30")) return undefined;
    failed = true;
    return { status: 502, headers: {}, body: "{}" };
  });
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(searches).toBe(30);
  // The people before it are kept; u30 is unfinished and the round resumes there.
  expect(r.page.items.map((i) => ("row" in i ? i.row?.user_id : null))).toEqual(people.slice(0, 29).map((p) => p.user_id));
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:29") });
});

test("the emails scope stops before a search the shared budget cannot serve, keeping the people it found", async () => {
  const gh = fakeGithub();
  const now = Date.parse("2026-12-01T12:00:00Z");
  const reset = (now + 45_000) / 1000;
  const rates = new Rates();
  // Another scope has already spent down the owner's search window to 16: the bulk walk may send one more, then it rests.
  rates.note("/search/commits", false, { headers: { "x-ratelimit-limit": "30", "x-ratelimit-remaining": "16", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "search" } });
  const http = async (req: Parameters<typeof gh.http>[0]) => {
    const r = await gh.http(req);
    return new URL(req.url).pathname.startsWith("/search/") ? { ...r, headers: { ...r.headers, "x-ratelimit-limit": "30", "x-ratelimit-remaining": "15", "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "search" } } : r;
  };
  const people = Array.from({ length: 5 }, (_, i) => ({ user_id: String(i + 1), handle: `u${i + 1}` }));
  const source = githubSource({ http, now: () => now, rates, config: { ...config({ orgs: ["Acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  for (const p of people) gh.set(`/users/${p.handle}`, { id: Number(p.user_id), email: null });
  let searches = 0;
  gh.serve("/search/commits", (u) => {
    searches += 1;
    return { items: [{ author: { login: u.searchParams.get("q")?.match(/author:(\S+)/)?.[1] ?? "" }, commit: { author: { email: "found@example.test" } } }] };
  });
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(searches).toBe(1);
  expect(r.page.items.map((i) => ("row" in i ? i.row?.user_id : null))).toEqual(["1"]);
  // The pass ends at its place, like the local cap: no account-wide wait, the next pass on the scope's cadence resumes there.
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:1") });
  expect(r.page.done).toBe(true);
  expect(r.page.retryAfterMs).toBeUndefined();
});
