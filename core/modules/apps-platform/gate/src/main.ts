// The gate's process: the visitor door on :3130 (Caddy's target for app hosts), the app door on :3131 (apps, over their
// own networks) and the test door on :3132 (app_page_canary's browser, over its own canary network). Its secret files are mounted read-only from the vault; the kernel created them.
import { readFileSync } from "node:fs";
import { createAppDoor, createGate, parsePool } from "./gate.ts";
import { signer } from "./identity.ts";
import { kernelClient } from "./kernel.ts";
import { createTestDoor, TEST_DOOR_PORT } from "./test-door.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const kernelUrl = need("GATE_KERNEL_URL");
const secretFile = need("GATE_SECRET_FILE");
const keyFile = need("GATE_KEY_FILE");
const pool = parsePool(process.env.GATE_POOL ?? "10.232.0.0/16");
const secret = () => readFileSync(secretFile, "utf8").trim();
const key = signer(readFileSync(keyFile, "utf8"));
const kernel = kernelClient({ url: kernelUrl, secret });
const log = (msg: string, port: number) => console.log(JSON.stringify({ msg, port }));
// The gate is its container's PID 1, where a signal with no handler is ignored and a stop waits out the whole grace for a
// SIGKILL. It keeps no state: what was in flight is the caller's to retry.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
createGate({ kernel, signer: () => key, pool, secret }).listen(3130, "0.0.0.0", () => log("gate listening (visitors)", 3130));
createAppDoor({ kernel: kernelUrl, secret, pool }).listen(3131, "0.0.0.0", () => log("gate listening (apps)", 3131));
createTestDoor({ kernel, signer: () => key, pool }).listen(TEST_DOOR_PORT, "0.0.0.0", () => log("gate listening (canary)", TEST_DOOR_PORT));
