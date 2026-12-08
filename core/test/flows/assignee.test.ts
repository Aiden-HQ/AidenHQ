import { afterEach, expect, test } from "bun:test";
import { answer, calls, fnCall, inputOf, loopWorld, type LoopWorld } from "../loop-world.ts";

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const call = (id: string, args: unknown) => fnCall(id, "core__task_create", JSON.stringify({ title: id, body: "x", ...(args as object) }));
const outputs = (body: Record<string, unknown> | undefined) => inputOf(body).filter((i) => i["type"] === "function_call_output").map((i) => String(i["output"]));

// One resolver names who holds a task: key, display name, id, me, owner; case and space ignored; doubt fails loudly.
test("an assignee is read by key, name, id, me or owner, and an unclear one is refused with the candidates", async () => {
  w = await loopWorld();
  const filer = await w.agent("filer");
  const ada = await w.agent("ada-eng");
  const bo = await w.agent("bo-eng");
  const owl = await w.agent("owner");
  const twin1 = await w.agent("twin-a");
  const twin2 = await w.agent("twin-b");
  const trap = await w.agent("trap");
  const gone = await w.agent("gone");
  await w.q("update core.agents set name = 'Ada Lovelace' where id = $1", [ada]);
  await w.q("update core.agents set name = 'The Twin' where id in ($1, $2)", [twin1, twin2]);
  // A name equal to another agent's key never takes the work from that agent, nor does one equal to a disabled agent's key.
  await w.q("update core.agents set name = 'ada-eng' where id = $1", [trap]);
  await w.q("update core.agents set enabled = false where id = $1", [gone]);
  await w.q("update core.agents set name = 'gone' where id = $1", [bo]);
  for (const a of [ada, bo, owl, twin1, twin2, trap]) w.replyAs(a, { events: answer("NO_REPLY") });
  const args: [string, unknown][] = [
    ["key", { assignee: "ada-eng" }],
    ["spaced", { assignee: "  ADA-Eng " }],
    ["name", { assignee: "ada lovelace" }],
    ["id", { assignee: ` ${bo.toUpperCase()} ` }],
    ["me", { assignee: "Me" }],
    ["owner", { assignee: "OWNER" }],
    ["none", {}],
    ["keyed owner", { assignee: { agent: "owner" } }],
    ["twins", { assignee: "the twin" }],
    ["nobody", { assignee: "nobody" }],
    ["disabled", { assignee: "gone" }],
  ];
  w.replyAs(filer, { events: calls(...args.map(([id, a]) => call(id, a))) }, { events: answer("NO_REPLY") });
  const t = await w.task(filer, { title: "filer" });
  await w.settled(t);
  const kids = await w.q("select title, assignee_agent_id, assignee_user_id from core.tasks where parent_id = $1 order by number", [t]);
  const held = (title: string) => kids.find((k) => k.title === title);
  expect(held("key")?.assignee_agent_id).toBe(ada);
  expect(held("spaced")?.assignee_agent_id).toBe(ada);
  expect(held("name")?.assignee_agent_id).toBe(ada);
  expect(held("id")?.assignee_agent_id).toBe(bo);
  expect(held("me")?.assignee_agent_id).toBe(filer);
  expect(held("owner")?.assignee_user_id).toBe(w.ownerId);
  expect(held("none")?.assignee_user_id).toBe(w.ownerId);
  expect(held("keyed owner")?.assignee_agent_id).toBe(owl);
  const out = w.bodies(filer).flatMap((b) => outputs(b));
  expect(kids.map((k) => k.title).sort()).toEqual(["id", "key", "keyed owner", "me", "name", "none", "owner", "spaced"]);
  expect(out.some((o) => o.startsWith('error: ambiguous_agent: "the twin" fits several agents: use one of their keys: twin-a (The Twin), twin-b (The Twin)'))).toBe(true);
  expect(out.some((o) => o.startsWith('error: unknown_agent: "nobody" is not an agent here') && o.includes("ada-eng (Ada Lovelace)") && !o.includes("gone,"))).toBe(true);
  expect(out.some((o) => o.startsWith("error: agent_disabled: agent gone is disabled"))).toBe(true);
});
