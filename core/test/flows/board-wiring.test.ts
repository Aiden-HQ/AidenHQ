import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeDigest } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { append, prune } from "../../src/events/index.ts";
import { WriteId } from "../../src/kinds/index.ts";
import { libraryCredential, libraryFetch } from "../../src/lifecycle/index.ts";
import { syncModuleSubscriptions } from "../../src/work/index.ts";
import { boardWorld, client, signIn } from "../board-world.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault } from "../fixtures/source-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";

// The kernel-side wiring of the Board: each route answers through the real composition, over HTTP, as a signed-in owner.
setDefaultTimeout(60_000);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("the kernel's Library is mounted: /api/modules answers with the installed modules", async () => {
  const library = { root: mkdtempSync(join(tmpdir(), "ahq-lib-")), fetch: { cacheDir: mkdtempSync(join(tmpdir(), "ahq-cache-")) } };
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: { listen: { port: 0, hostname: "127.0.0.1" }, library } });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const c = client(http.url, await signIn(h, http.url));
  const res = await c.get("/api/modules");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ modules: expect.any(Array), library: [], problems: [] });
});

test("Flow counts the window's attempts, not every attempt the task ever had", async () => {
  const x = await boardWorld();
  cleanups.push(() => x.close());
  const agent = await x.agent("worker");
  const task = await x.task(agent, { title: "ran long ago" });
  await x.settled(task);
  await x.q("update core.attempts set started_at = now() - interval '10 days' where task_id = $1", [task]);
  const attempts = async (days: number) => z.object({ journeys: z.array(z.object({ attempts: z.number(), failed: z.number() })) }).parse((await x.call("GET", "/api/flow", { input: { days } })).body).journeys[0]?.attempts;
  expect(await attempts(7)).toBe(0);
  expect(await attempts(14)).toBe(1);
  // A failure counts when the attempt ends: one that started 25 hours ago and failed now is in a one-day window.
  await x.q("update core.attempts set started_at = now() - interval '25 hours', ended_at = now(), state = 'failed' where task_id = $1", [task]);
  const failed = async (days: number) => z.object({ journeys: z.array(z.object({ attempts: z.number(), failed: z.number() })) }).parse((await x.call("GET", "/api/flow", { input: { days } })).body).journeys[0];
  expect(await failed(1)).toMatchObject({ attempts: 0, failed: 1 });
});

test("an imported write opens by its own id only; its legacy record's id is not found", async () => {
  const x = await boardWorld();
  cleanups.push(() => x.close());
  const agent = await x.agent("mailer");
  const task = await x.task(agent, { title: "legacy task" });
  await x.settled(task);
  const id = WriteId.parse(randomUUID());
  const args = { text: "hello" };
  await x.q(
    `insert into core.writes (id, workspace_id, task_id, agent_id, origin, connection, tool, args, digest, effect_key, authority, state, outcome)
     values ($1, $2, $3, $4, '{"kind":"import","legacy":"pc-write-7"}', 'chat', 'send', $5, $6, 'k1', 'owner', 'delivered', '"sent"')`,
    [id, x.ws, task, agent, JSON.stringify(args), writeDigest({ connection: "chat", tool: "send", account: undefined, args })],
  );
  const own = await x.call("GET", "/api/writes/:id", { params: { id } });
  expect(own.status).toBe(200);
  expect((await x.call("GET", "/api/writes/:id", { params: { id: "pc-write-7" } })).status).toBe(404);
});

test("a reassignment answers who held the task and where it sat, so Undo needs no earlier read", async () => {
  const x = await boardWorld();
  cleanups.push(() => x.close());
  const agent = await x.agent("helper");
  const made = await x.call("POST", "/api/tasks", { input: { title: "mine", assignee: "me", bucket: "tomorrow", planOn: "2026-12-09" } });
  const id = z.object({ id: z.string() }).parse(made.body).id;
  const planned = async () => (await x.q("select count(*)::int as n from events.log where task_id = $1 and kind = 'task.planned'", [id]))[0]?.n;
  const before = await planned();
  const given = await x.call("POST", "/api/tasks/:id/assign", { params: { id }, input: { to: agent } });
  expect(given.body).toMatchObject({ ok: true, undo: { to: "me", plan: { bucket: "tomorrow", planOn: "2026-12-09" } } });
  // Handed back: the answer is the agent, and an agent's task has no placement to restore.
  const back = await x.call("POST", "/api/tasks/:id/assign", { params: { id }, input: { to: "me" } });
  expect(back.body).toMatchObject({ ok: true, undo: { to: agent, plan: null } });
  // Reading nothing first: neither hand-over wrote a plan event.
  expect(await planned()).toBe(before);
});

test("the kernel builds the Library fetch with the install's credential, not only a cache dir", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ahq-data-"));
  // The install's code host: the read credential is the App's token for the repository the URL names.
  const asked: string[] = [];
  const codeHost = { as: async (repo: string, access: "read") => (asked.push(`${repo}:${access}`), { token: "install-token" }) };
  const fetch = libraryFetch(dataDir, libraryCredential(codeHost));
  expect(fetch.cacheDir).toBe(join(dataDir, "modules-cache"));
  if (!fetch.credential) throw new Error("the Library fetch has no credential: a private pin would fetch anonymously");
  expect(await fetch.credential("https://github.com/acme/instance.git")).toBe("install-token");
  expect(await fetch.credential("https://github.com/acme/instance/")).toBe("install-token");
  expect(asked).toEqual(["acme/instance:read", "acme/instance:read"]);
  // Without a code host the fetch still lists and installs public sources, with no credential spread.
  const bare = libraryFetch(dataDir);
  expect(bare).toEqual({ cacheDir: join(dataDir, "modules-cache") });
});
