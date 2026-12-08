import { afterEach, expect, test } from "bun:test";
import { MASK } from "../../src/text/index.ts";
import { boardWorld, type BoardWorld } from "../board-fixture.ts";

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const KEY = `ghp_${"a1B2c3D4e5".repeat(4)}`;

test("a key the owner types into a task's edit is stored masked", async () => {
  const x = (w = await boardWorld());
  const made = await x.call("POST", "/api/tasks", { input: { title: "Plain", body: "plain", assignee: "me" } });
  expect(made.status).toBe(200);
  const task = (made.body as { id: string }).id;
  const edited = await x.call("POST", "/api/tasks/:id/edit", { params: { id: task }, input: { title: `Use ${KEY}`, description: `token is ${KEY}` } });
  expect(edited.status).toBe(200);
  const row = (await x.q("select title, body from core.tasks where id = $1", [task]))[0];
  expect(`${row.title} ${row.body}`).not.toContain(KEY);
  expect(row.body).toBe(`token is ${MASK}`);
});
