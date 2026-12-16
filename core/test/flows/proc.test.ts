import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supervise, type Supervised } from "../../src/proc/index.ts";
import { until } from "../until.ts";

const child = new URL("../fixtures/proc/child.ts", import.meta.url).pathname;
let sup: Supervised | undefined;
afterEach(async () => {
  await sup?.stop();
  sup = undefined;
});
const start = (env: Record<string, string>) =>
  supervise({ name: "t", argv: [process.execPath, child], env: { PATH: process.env.PATH ?? "", ...env }, cwd: process.cwd(), livenessMs: 1000, backoff: { firstMs: 100, maxMs: 1000 }, ipc: "node" });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a blocked child is killed and restarted, and stop never restarts", async () => {
  const seen: string[] = [];
  sup = start({ BLOCK_MS: "10000" });
  sup.on("down", () => seen.push("down"));
  sup.on("up", () => seen.push("up"));
  await until("the first child", async () => sup?.pid() !== undefined);
  const first = sup.pid();
  const at = Date.now();
  await until("a new child", async () => sup?.pid() !== undefined && sup.pid() !== first, 5_000);
  expect(Date.now() - at).toBeLessThan(3_500);
  expect(seen.slice(-2)).toEqual(["down", "up"]);
  await sup.stop();
  let ups = 0;
  sup = start({});
  sup.on("up", () => ups++);
  await until("the child", async () => ups === 1);
  await sup.stop();
  await Bun.sleep(500); // sleep: nothing observable happens when a stopped child is correctly not restarted
  expect([ups, sup.pid()]).toEqual([1, undefined]);
}, 20_000);

test("a wall-clock jump across a host suspend does not kill a pinging child as SILENT", async () => {
  sup = start({});
  const downs: string[] = [];
  sup.on("down", (why) => downs.push(why));
  await until("the child", async () => sup?.pid() !== undefined);
  const pid = sup.pid();
  const realNow = Date.now;
  let step = 0;
  // Each wall-clock read is far past the last one, as after a host suspend, while the child keeps pinging.
  const spy = spyOn(Date, "now").mockImplementation(() => realNow() + (step += 10_000_000));
  try {
    await Bun.sleep(500); // sleep: several supervisor liveness ticks under the jumped wall clock
    expect(sup.pid()).toBe(pid);
    expect(downs).toEqual([]);
  } finally {
    spy.mockRestore();
  }
}, 20_000);

test("grandchildren die with the group, and a killed parent takes its child and grandchild with it", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "proc-")), "pid");
  sup = start({ BLOCK_MS: "10000", GRANDCHILD_PID_FILE: file });
  await until("the grandchild", async () => { try { return Number(readFileSync(file, "utf8")) > 0; } catch { return false; } });
  const grandchild = Number(readFileSync(file, "utf8"));
  expect(alive(grandchild)).toBe(true);
  const first = sup.pid();
  await until("the kill", async () => sup?.pid() !== first, 5_000);
  await until("the grandchild to die", async () => !alive(grandchild), 2_000);
  await sup.stop();

  const dir = mkdtempSync(join(tmpdir(), "proc-"));
  const grandchildFile = join(dir, "grandchild");
  const parentFile = join(dir, "parent");
  const parent = Bun.spawn([process.execPath, new URL("../fixtures/proc/parent.ts", import.meta.url).pathname], {
    env: { PATH: process.env.PATH ?? "", GRANDCHILD_PID_FILE: grandchildFile, PARENT_PID_FILE: parentFile },
    stdio: ["ignore", "inherit", "inherit"],
  });
  await until("the grandchild", async () => { try { return Number(readFileSync(grandchildFile, "utf8")) > 0; } catch { return false; } });
  await until("the parent's pid", async () => { try { return Number(readFileSync(parentFile, "utf8")) > 0; } catch { return false; } });
  const orphan = Number(readFileSync(grandchildFile, "utf8"));
  const parentPid = Number(readFileSync(parentFile, "utf8"));
  expect(alive(orphan)).toBe(true);
  process.kill(parentPid, "SIGTERM");
  await until("the parent to die", async () => !alive(parentPid), 5_000);
  await until("the grandchild to die", async () => !alive(orphan), 2_000);
  await parent.exited;
}, 30_000);

test("a child that cannot start, or a launch that throws, is retried and stops cleanly; concurrent stops all return", async () => {
  const downs: string[] = [];
  sup = supervise({ name: "t", argv: ["/nonexistent/binary"], env: {}, cwd: process.cwd(), livenessMs: 1000, backoff: { firstMs: 50, maxMs: 100 }, ipc: "socket" });
  sup.on("down", (why) => downs.push(why));
  await until("two failed starts", async () => downs.length >= 2, 3_000);
  await sup.stop();

  let tries = 0;
  const thrown: string[] = [];
  sup = supervise({ name: "t", argv: () => { tries++; throw new Error("no token yet"); }, env: {}, cwd: process.cwd(), livenessMs: 1000, backoff: { firstMs: 50, maxMs: 100 }, ipc: "socket" });
  sup.on("down", (why) => thrown.push(why));
  await until("a retry", async () => tries >= 2, 3_000);
  expect(thrown[0]).toBe("could not start: no token yet");
  const live = start({});
  await until("the child", async () => live.pid() !== undefined);
  await Promise.all([live.stop(), live.stop()]);
}, 20_000);
