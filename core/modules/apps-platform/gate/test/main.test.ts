import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The gate runs as its container's PID 1, where a signal with no handler is ignored and the stop waits out Docker's grace. A
// child here is not PID 1 (an unhandled SIGTERM kills it), so the exit code tells the two apart: 0 only when the gate handled it.
// The preload puts every door on a port the OS assigns and prints it.
let dir = "";
let kernel: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  kernel?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function startGate(kernelUrl: string) {
  dir = mkdtempSync(join(tmpdir(), "gate-main-"));
  writeFileSync(join(dir, "secret"), "gate-secret\n");
  for (const f of ["key", "apps-key"]) writeFileSync(join(dir, f), generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "fixtures/any-port.ts"), join(import.meta.dir, "../src/main.ts")], {
    env: { ...process.env, GATE_KERNEL_URL: kernelUrl, GATE_POOL: "127.0.0.0/16", GATE_SECRET_FILE: join(dir, "secret"), GATE_KEY_FILE: join(dir, "key"), GATE_APPS_KEY_FILE: join(dir, "apps-key") },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  let out = "";
  while ((out.match(/gate listening/g) ?? []).length < 3) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the gate exited before it listened: ${out}`);
    out += new TextDecoder().decode(value);
  }
  const ports = new Map([...out.matchAll(/^bound (\d+) (\d+)$/gm)].map((m) => [Number(m[1]), Number(m[2])]));
  return { child, appDoor: ports.get(3131) ?? 0 };
}

test("the gate exits 0 on SIGTERM once it listens", async () => {
  const { child } = await startGate("http://127.0.0.1:9");
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect(child.signalCode).toBeNull();
});

test("an app's call already at the kernel is answered before the gate exits", async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  kernel = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/apps/v1/tools/write") return Response.json({});
      reached.resolve();
      await release.promise;
      return Response.json({ id: "rec_1" });
    },
  });
  const { child, appDoor } = await startGate(`http://127.0.0.1:${kernel.port}`);
  const call = fetch(`http://127.0.0.1:${appDoor}/apps/v1/tools/write`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  await reached.promise;
  child.kill("SIGTERM");
  // The kernel answers only once the gate has taken the stop: its door refuses a new call (503) or connection.
  await until(() => fetch(`http://127.0.0.1:${appDoor}/apps/v1/ping`).then((r) => r.status === 503, () => true));
  release.resolve();
  const res = await call;
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "rec_1" });
  expect(await child.exited).toBe(0);
});

async function until(ok: () => Promise<boolean>) {
  for (let i = 0; i < 500; i++) if (await ok()) return;
  throw new Error("the gate never stopped taking connections");
}
