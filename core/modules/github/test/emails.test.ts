import { expect, test } from "bun:test";
import { githubSource } from "../src/source.ts";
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
  gh.failures.push((req) => (new URL(req.url).pathname === "/search/commits" ? { status: 403, headers: { "retry-after": "45", "x-ratelimit-limit": "30", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 45) }, body: JSON.stringify({ message: "You have exceeded a secondary rate limit." }) } : undefined));
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  expect(r.page.items.map((i) => ("row" in i ? i.row : null))).toEqual([{ user_id: "1", email: "ada@example.test" }]);
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:1") });
  expect(r.page.retryAfterMs).toBe(45_000);
  // Not done: the walk resumes after the wait rather than waiting for the next cadence.
  expect(r.page.done).toBe(false);
  // GitHub's answer named the search budget as used up, so the next pass is not sent: it waits the reset at the same place.
  const none = await source.fetch("emails:acme", cursor("after:1"), "live", {});
  if (!("page" in none)) throw new Error(JSON.stringify(none));
  expect(none.page).toMatchObject({ items: [], next: { kind: "token", ...cursor("after:1") }, done: false, yieldMs: 45_000 });
  expect(none.page.retryAfterMs).toBeUndefined();
});

test("a round looks up only the people it has not looked up lately, so a person without an address is not searched every week", async () => {
  const gh = fakeGithub();
  let now = Date.parse("2026-12-01T12:00:00Z");
  const people = [{ user_id: "1", handle: "ada" }, { user_id: "2", handle: "quiet" }];
  const source = githubSource({ http: gh.http, now: () => now, config: { ...config({ orgs: ["acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  gh.set("/users/ada", { id: 1, email: null });
  gh.set("/users/quiet", { id: 2, email: null });
  gh.serve("/search/commits", () => ({ items: [] }));
  const first = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in first) || !first.page.state) throw new Error(JSON.stringify(first));
  expect(gh.log.filter((l) => l.startsWith("GET /users/"))).toHaveLength(2);
  // The next round, a week on: the same two people still have no address, and nobody is read again.
  now += 8 * 24 * 3_600_000;
  const again = await source.fetch("emails:acme", cursor("done:2026-12-01T12:00:00.000Z"), "live", first.page.state.set ?? {});
  if (!("page" in again)) throw new Error(JSON.stringify(again));
  expect(gh.log.filter((l) => l.startsWith("GET /users/"))).toHaveLength(2);
  expect(again.page.next).toEqual({ kind: "token", ...cursor("done:2026-12-09T12:00:00.000Z") });
  // A month on they are looked up again.
  now += 30 * 24 * 3_600_000;
  await source.fetch("emails:acme", cursor("done:2026-12-09T12:00:00.000Z"), "live", again.page.state?.set ?? {});
  expect(gh.log.filter((l) => l.startsWith("GET /users/"))).toHaveLength(4);
});

test("a background walk stops at the budget's floor and waits for the reset, leaving the rest of the budget to the live feed", async () => {
  const gh = fakeGithub();
  const now = Date.parse("2026-12-01T12:00:00Z");
  const reset = String(now / 1000 + 1800);
  // GitHub's core budget as each answer reports it: 2,000 of 5,000 left, under the bulk floor (half).
  const http = async (req: Parameters<typeof gh.http>[0]) => {
    const r = await gh.http(req);
    return { ...r, headers: { ...r.headers, "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "2000", "x-ratelimit-reset": reset } };
  };
  const people = [{ user_id: "1", handle: "ada" }, { user_id: "2", handle: "bob" }, { user_id: "3", handle: "cy" }];
  const source = githubSource({ http, now: () => now, config: { ...config({ orgs: ["acme"] }), noEmail: async (after) => people.filter((p) => Number(p.user_id) > Number(after)) } });
  gh.set("/users/ada", { id: 1, email: "ada@example.test" });
  gh.set("/users/bob", { id: 2, email: "bob@example.test" });
  gh.set("/users/cy", { id: 3, email: "cy@example.test" });
  const r = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in r)) throw new Error(JSON.stringify(r));
  // The first lookup went (the budget was unknown); the next found the floor and ended the pass at its place, waiting the reset.
  expect(r.page.items).toHaveLength(1);
  expect(r.page.next).toEqual({ kind: "token", ...cursor("after:1") });
  expect(r.page.done).toBe(false);
  expect(r.page.yieldMs).toBe(1_800_000);
  expect(r.page.retryAfterMs).toBeUndefined();
  expect(gh.log).toEqual(["GET /users/ada"]);
});

test("a commit search that came back incomplete is not remembered as no address: the person is searched again", async () => {
  const gh = fakeGithub();
  const now = Date.parse("2026-12-01T12:00:00Z");
  const source = githubSource({ http: gh.http, now: () => now, config: { ...config({ orgs: ["acme"] }), noEmail: async (after) => (after === "" || after === "0" ? [{ user_id: "1", handle: "ada" }] : []) } });
  gh.set("/users/ada", { id: 1, email: null });
  gh.serve("/search/commits", () => ({ incomplete_results: true, items: [] }));
  const first = await source.fetch("emails:acme", cursor(""), "live", {});
  if (!("page" in first)) throw new Error(JSON.stringify(first));
  expect(first.page.state?.set?.["looked"]).toEqual({});
});
