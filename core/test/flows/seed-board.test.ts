import { afterEach, expect, test } from "bun:test";
import { seedBoard } from "../../scripts/seed-board.ts";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { World } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// Only the module that declares Aiden and the one whose skills he lists: the seed's fresh state needs his agent, not the other modules.
const front = () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-seed-"));
  for (const m of ["chief-of-staff", "tasks"]) cpSync(new URL(`../../modules/${m}`, import.meta.url).pathname, join(dir, m), { recursive: true });
  return dir;
};

test("every seeded state gives Aiden a chat, so Ask Aiden has a composer", async () => {
  w = await hostWorld({ dirs: { official: front() } });
  await seedBoard(w, "fresh", async () => undefined, new AbortController().signal);
  const [aiden] = await w.q("select chat_task from core.agents where key = 'chief-of-staff'");
  expect(aiden?.chat_task).toEqual(expect.any(String));
}, 60_000);
