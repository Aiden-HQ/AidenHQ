// The production watchdog (`aidenhq kernel`) over the stand-in kernel, with a short liveness window.
import { watchKernel } from "../../../src/lifecycle/index.ts";

watchKernel([process.execPath, new URL("./kernel-child.ts", import.meta.url).pathname], { livenessMs: 1000, drainMs: 5000 });
