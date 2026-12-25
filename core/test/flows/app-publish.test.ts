import { expect, test } from "bun:test";
import { refuse } from "../../src/kinds/index.ts";
import { publishAppCode, type OwnerWrite } from "../../src/board/index.ts";
import { ownerTickets, type AppCode } from "../../src/sandbox/index.ts";

// The owner's own writes for an app's code, with the writes themselves faked: what is asked, in what order, and what is never asked.

const MANIFEST = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: tracker\ntitle: T\ndescription: D.\napps:\n  - { name: tracker, description: d, owner: bot, own_repo: acme-agents/tracker }\n";
const prop = { name: "tracker", base: "a".repeat(40), files: { "manifest.yaml": MANIFEST }, plan: "A plan." };

function rig(o: { head?: string; changes?: Awaited<ReturnType<AppCode["changes"]>>; destination?: ReturnType<AppCode["destination"]>; invalid?: ReturnType<AppCode["validate"]>; answer?: (tool: string, n: number) => Awaited<ReturnType<OwnerWrite>> } = {}) {
  const asked: { tool: string; key: string; args: unknown }[] = [];
  const tickets = ownerTickets();
  const code: AppCode = {
    starter: () => refuse("no_app_starter", "none"),
    head: async () => o.head,
    destination: () => o.destination,
    validate: () => o.invalid,
    start: async () => refuse("x", "x"),
    changes: async () => o.changes ?? { files: [["a.ts", "a\n"]], delete: [], seed: "5".repeat(40) },
  };
  const held: boolean[] = [];
  const write: OwnerWrite = async (w) => {
    asked.push({ tool: `${w.connection}.${w.tool}`, key: w.key, args: w.args });
    // What the write's own preparation finds: a ticket for exactly these arguments.
    if (w.tool === "publish_app") held.push(tickets.take({ ...(w.args as object), repo: "acme-agents/other" }), tickets.take(w.args));
    return o.answer?.(`${w.connection}.${w.tool}`, asked.length) ?? { kind: "ok", result: w.tool === "publish_app" ? { branch: "build/x", number: 7, url: "https://github.com/acme-agents/tracker/pull/7" } : {} };
  };
  return { asked, tickets, held, run: () => publishAppCode({ code, tickets, write }, prop, { base: "5".repeat(40), files: { "a.ts": "a\n" } }) };
}

test("a new app: its repository is made and given its settings, then the change set is published with the owner's ticket", async () => {
  const r = rig();
  expect(await r.run()).toEqual({ repo: "acme-agents/tracker", branch: "build/x", number: 7, url: "https://github.com/acme-agents/tracker/pull/7" });
  expect(r.asked.map((a) => a.tool)).toEqual(["github.repo_create", "github.repo_settings", "code.publish_app"]);
  const publish = r.asked[2];
  // The ticket is for exactly the arguments the write carries, and none is left once the asking ends.
  expect(r.held).toEqual([false, true]);
  expect(r.tickets.take(publish?.args)).toBe(false);
  expect(publish?.args).toMatchObject({ repo: "acme-agents/tracker", deploy: "main", seed: "5".repeat(40), files: [{ path: "a.ts", text: "a\n" }] });
  expect(String((publish?.args as { branch: string }).branch)).toMatch(/^build\/[0-9a-f]{12}$/);
});

test("an existing repository is not made again, and an existing app's change set carries its base", async () => {
  const r = rig({ head: "7".repeat(40), changes: { files: [["a.ts", "a\n"]], delete: ["old.ts"] } });
  await r.run();
  expect(r.asked.map((a) => a.tool)).toEqual(["code.publish_app"]);
  expect(r.asked[0]?.args).toMatchObject({ base: "5".repeat(40), delete: ["old.ts"] });
  expect(r.asked[0]?.args).not.toHaveProperty("seed");
  // An existing app with no branch in its entry is judged by nothing new: only a new repository carries the platform's default.
  expect(r.asked[0]?.args).not.toHaveProperty("deploy");
});

test("every refusal comes before the first write", async () => {
  expect(await rig({ destination: refuse("outside_publish_app", "no") }).run()).toMatchObject({ kind: "refused", code: "outside_publish_app" });
  const stale = rig({ changes: refuse("base_moved", "moved") });
  expect(await stale.run()).toMatchObject({ kind: "refused", code: "base_moved" });
  expect(stale.asked).toEqual([]);
  // A file the publication would refuse never leaves a repository behind.
  const invalid = rig({ invalid: refuse("bad_proposal", "app/.env: a file that holds secrets is never proposed") });
  expect(await invalid.run()).toMatchObject({ kind: "refused", code: "bad_proposal" });
  expect(invalid.asked).toEqual([]);
  const nameless = rig();
  expect(await publishAppCode({ code: { ...({} as AppCode) }, tickets: nameless.tickets, write: async () => ({ kind: "ok", result: {} }) }, { ...prop, files: { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: tracker\n" } }, { base: "5".repeat(40), files: {} })).toMatchObject({ kind: "refused", code: "bad_proposal" });
});

test("a repository that could not be made stops the proposal, and a publication whose answer was lost is not sent again", async () => {
  const noRepo = rig({ answer: (tool) => (tool === "github.repo_create" ? { kind: "refused", code: "tool_refuses", why: "GitHub isn't connected" } : { kind: "ok", result: {} }) });
  expect(await noRepo.run()).toMatchObject({ kind: "refused", code: "tool_refuses" });
  expect(noRepo.asked.map((a) => a.tool)).toEqual(["github.repo_create"]);
  const lost = rig({ head: "7".repeat(40), changes: { files: [["a.ts", "a\n"]], delete: [] }, answer: () => ({ kind: "unknown", why: "lost" }) });
  expect(await lost.run()).toMatchObject({ kind: "refused", code: "delivery_unknown" });
  expect(lost.asked).toHaveLength(1);
});

test("a write still being sent is not sent again under a fresh key", async () => {
  const busy = rig({ head: "7".repeat(40), changes: { files: [["a.ts", "a\n"]], delete: [] }, answer: () => ({ kind: "refused", code: "in_flight", why: "this write is being sent right now" }) });
  expect(await busy.run()).toMatchObject({ kind: "refused", code: "in_flight" });
  expect(busy.asked).toHaveLength(1);
});

test("a publication answered from its row leaves no unused ticket behind", async () => {
  const r = rig({ head: "7".repeat(40), changes: { files: [["a.ts", "a\n"]], delete: [] }, answer: () => ({ kind: "ok", result: {} }) });
  const write = r.asked;
  await publishAppCode({ code: { head: async () => "7".repeat(40), destination: () => undefined, validate: () => undefined, changes: async () => ({ files: [["a.ts", "a\n"]], delete: [] }) } as unknown as AppCode, tickets: r.tickets, write: async (w) => (write.push({ tool: w.tool, key: w.key, args: w.args }), { kind: "ok", result: {} }) }, prop, { base: "5".repeat(40), files: { "a.ts": "a\n" } });
  expect(r.tickets.take(write[0]?.args)).toBe(false);
});
