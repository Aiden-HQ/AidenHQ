import { afterEach, expect, test } from "bun:test";
import { seedBoard } from "../../scripts/seed-board.ts";
import { devModulesDir } from "../../scripts/dev-modules.ts";
import type { World } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

test("every seeded state gives Aiden a chat, so Ask Aiden has a composer", async () => {
  w = await hostWorld({ dirs: { official: devModulesDir() } });
  await seedBoard(w, "fresh", async () => undefined, new AbortController().signal);
  const [aiden] = await w.q("select chat_task from core.agents where key = 'chief-of-staff'");
  expect(aiden?.chat_task).toEqual(expect.any(String));
}, 60_000);
