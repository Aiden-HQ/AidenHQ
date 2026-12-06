import { afterEach, expect, test } from "bun:test";
import { seedBoard } from "../../scripts/seed-board.ts";
import { world, type World } from "../fixture.ts";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

test("every seeded state gives Aiden a chat, so Ask Aiden has a composer", async () => {
  w = await world();
  await seedBoard(w, "fresh", async () => undefined);
  const [aiden] = await w.q("select chat_task from core.agents where key = 'chief-of-staff'");
  expect(aiden?.chat_task).toEqual(expect.any(String));
});
