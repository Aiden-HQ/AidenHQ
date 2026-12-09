import { test } from "bun:test";
import { world } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";
import { githubWorld } from "../github-world.ts";
const time = async (label: string, mk: () => Promise<{ close(): Promise<void> }>) => {
  for (let i = 0; i < 4; i++) {
    let t = performance.now();
    const g = await mk(); const tb = performance.now() - t;
    t = performance.now(); await g.close(); const tc = performance.now() - t;
    console.log(`PROFILE ${label} boot ${tb.toFixed(0)}ms close ${tc.toFixed(0)}ms`);
  }
};
test("profile world", () => time("world", () => world()), 120000);
test("profile hostWorld", () => time("hostWorld", () => hostWorld()), 120000);
test("profile githubWorld", () => time("githubWorld", () => githubWorld()), 120000);
