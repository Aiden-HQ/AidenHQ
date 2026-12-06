// A supervised child: pings its parent, optionally blocks its loop, and optionally leaves a grandchild behind.
import { writeFileSync } from "node:fs";
import { pingParent } from "../../../src/proc/index.ts";

pingParent(100);
if (process.env.GRANDCHILD_PID_FILE) writeFileSync(process.env.GRANDCHILD_PID_FILE, String(Bun.spawn([process.execPath, "-e", "setInterval(() => undefined, 600000)"]).pid));
const block = Number(process.env.BLOCK_MS ?? 0);
if (block) setTimeout(() => { const until = Date.now() + block; while (Date.now() < until); }, 300);
setInterval(() => undefined, 60_000);
