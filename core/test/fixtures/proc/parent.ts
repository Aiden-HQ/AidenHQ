// A supervising parent: runs the proc child (which leaves a grandchild), reports its own pid, and stays alive until killed.
import { writeFileSync } from "node:fs";
import { supervise } from "../../../src/proc/index.ts";

const child = new URL("./child.ts", import.meta.url).pathname;
supervise({
  name: "parent-test",
  argv: [process.execPath, child],
  env: { PATH: process.env.PATH ?? "", GRANDCHILD_PID_FILE: process.env.GRANDCHILD_PID_FILE ?? "" },
  cwd: process.cwd(),
  livenessMs: 1000,
  backoff: { firstMs: 100, maxMs: 1000 },
  ipc: "node",
});
if (process.env.PARENT_PID_FILE) writeFileSync(process.env.PARENT_PID_FILE, String(process.pid));
setInterval(() => undefined, 60_000);
