import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The gate runs as its container's PID 1, where a signal with no handler is ignored and the stop waits out Docker's grace. A
// child here is not PID 1 (an unhandled SIGTERM kills it), so the exit code tells the two apart: 0 only when the gate handled it.
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the gate exits 0 on SIGTERM once it listens", async () => {
  dir = mkdtempSync(join(tmpdir(), "gate-main-"));
  writeFileSync(join(dir, "secret"), "gate-secret\n");
  writeFileSync(join(dir, "key"), generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "fixtures/any-port.ts"), join(import.meta.dir, "../src/main.ts")], {
    env: { ...process.env, GATE_KERNEL_URL: "http://127.0.0.1:9", GATE_SECRET_FILE: join(dir, "secret"), GATE_KEY_FILE: join(dir, "key") },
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
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect(child.signalCode).toBeNull();
});
