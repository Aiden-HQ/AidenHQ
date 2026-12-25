// The gate's process: the visitor door on :3130 (Caddy's target for app hosts), the app door on :3131 (apps, over their
// own networks) and the pass door on :3132 (the kernel, a page render's or canary's browser, over their own networks). Its secret
// files are mounted read-only from the vault: the gate secret, its own key (people) and the apps platform's key (agents).
import { readFileSync } from "node:fs";
import { createAppDoor, createGate, parsePool } from "./gate.ts";
import { signer } from "./identity.ts";
import { kernelClient } from "./kernel.ts";
import { createPassDoor, PASS_DOOR_PORT } from "./pass-door.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const kernelUrl = need("GATE_KERNEL_URL");
const secretFile = need("GATE_SECRET_FILE");
const keyFile = need("GATE_KEY_FILE");
// Mounted by an updater that knows it: without it, agents are refused at the pass door and people are still served.
const appsKeyFile = process.env.GATE_APPS_KEY_FILE;
const pool = parsePool(process.env.GATE_POOL ?? "10.232.0.0/16");
const secret = () => readFileSync(secretFile, "utf8").trim();
const key = signer(readFileSync(keyFile, "utf8"));
const appsKey = appsKeyFile ? signer(readFileSync(appsKeyFile, "utf8")) : undefined;
const kernel = kernelClient({ url: kernelUrl, secret });
const log = (msg: string, port: number) => console.log(JSON.stringify({ msg, port }));
const visitors = createGate({ kernel, signer: () => key, pool }).listen(3130, "0.0.0.0", () => log("gate listening (visitors)", 3130));
let stopping = false;
const apps = createAppDoor({ kernel: kernelUrl, secret, pool, stopping: () => stopping }).listen(3131, "0.0.0.0", () => log("gate listening (apps)", 3131));
const passes = createPassDoor({ kernel, signer: () => key, ...(appsKey ? { appsSigner: () => appsKey } : {}), secret, pool }).listen(PASS_DOOR_PORT, "0.0.0.0", () => log("gate listening (passes)", PASS_DOOR_PORT));

// The gate is its container's PID 1, where a signal with no handler is ignored and a stop waits out the whole grace for a
// SIGKILL. On a stop every door closes, but an app's call already on its way to the kernel gets up to STOP_MS to be answered:
// cut short, the app sees an error for a write that may have run (its retry under the same key reads the outcome). A call that arrives after the stop, on a
// connection kept alive, is refused before it reaches the kernel.
const STOP_MS = 5_000;
const stop = () => {
  stopping = true;
  for (const door of [visitors, passes]) {
    door.close();
    door.closeAllConnections();
  }
  apps.close(() => process.exit(0));
  // A kept-alive connection goes idle once its answer is sent; closing those lets `close` finish without the deadline.
  setInterval(() => apps.closeIdleConnections(), 100).unref();
  setTimeout(() => process.exit(0), STOP_MS).unref();
};
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, stop);
