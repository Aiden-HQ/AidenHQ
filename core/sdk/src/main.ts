import { z } from "zod";
import type { ModuleDef } from "./module.ts";
import { runWorker } from "./worker.ts";

// The worker process: the kernel passes its socket, capability token and module bundles in a cleared environment.
const Env = z.object({ AIDENHQ_SOCKET: z.string().min(1), AIDENHQ_CAP: z.string().min(1), AIDENHQ_MODULES: z.string().min(2) });
const Modules = z.array(z.object({ name: z.string(), file: z.string() }));
const Def = z.object({ default: z.custom<ModuleDef>((v) => typeof v === "object" && v !== null) });

const env = Env.parse(process.env);
// A module that throws while loading, or exports no module, answers every call with why; the others still serve.
const modules = await Promise.all(
  Modules.parse(JSON.parse(env.AIDENHQ_MODULES)).map(async (m) => {
    try {
      return { name: m.name, def: Def.parse(await import(m.file)).default };
    } catch (err) {
      return { name: m.name, failed: `the module failed to load: ${err instanceof Error ? err.message : String(err)}` };
    }
  }),
);
await runWorker(env.AIDENHQ_SOCKET, env.AIDENHQ_CAP, modules);
process.exit(0);
