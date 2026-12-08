import { afterEach, expect, test } from "bun:test";
import { resolveHolder } from "../../src/loop/assignee.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// One resolver names who holds a task: key, display name, id, me, owner; case and space ignored; doubt fails loudly.
test("an assignee is read by key, name, id, me or owner, and an unclear one is refused with the candidates", async () => {
  w = await loopWorld();
  const filer = await w.agent("filer");
  const ada = await w.agent("ada-eng");
  const bo = await w.agent("bo-eng");
  const twin1 = await w.agent("twin-a");
  const twin2 = await w.agent("twin-b");
  await w.q("update core.agents set name = 'Ada Lovelace' where id = $1", [ada]);
  await w.q("update core.agents set name = 'Bo' where id = $1", [bo]);
  await w.q("update core.agents set name = 'The Twin' where id in ($1, $2)", [twin1, twin2]);
  // A name that equals another agent's key never takes the work from the agent that key belongs to.
  const trap = await w.agent("trap");
  await w.q("update core.agents set name = 'ada-eng' where id = $1", [trap]);
  const store = w.core.store;
  const read = (ref: string) => resolveHolder(store, w!.ws, ref, filer);

  expect(await read("ada-eng")).toEqual({ found: { agent: ada } });
  expect(await read("  ADA-Eng ")).toEqual({ found: { agent: ada } });
  expect(await read("ada lovelace")).toEqual({ found: { agent: ada } });
  expect(await read(` ${bo.toUpperCase()} `)).toEqual({ found: { agent: bo } });
  expect(await read("Me")).toEqual({ found: { agent: filer } });
  expect(await read("OWNER")).toEqual({ found: { user: w.ownerId } });
  expect(await read("user")).toEqual({ found: { user: w.ownerId } });
  expect(await resolveHolder(store, w.ws, "owner", filer, { owner: false })).toMatchObject({ code: "unknown_agent" });

  const twins = await read("the twin");
  expect(twins).toMatchObject({ code: "ambiguous_agent" });
  expect("error" in twins && twins.error).toContain("twin-a (The Twin), twin-b (The Twin)");
  const nobody = await read("nobody");
  expect(nobody).toMatchObject({ code: "unknown_agent" });
  expect("error" in nobody && nobody.error).toContain("ada-eng (Ada Lovelace)");

  await w.q("update core.agents set enabled = false where id = $1", [bo]);
  expect(await read("bo")).toMatchObject({ code: "unknown_agent" });
});
