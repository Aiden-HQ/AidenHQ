import { z } from "zod";
import type { AttemptRef } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Vault } from "../modhost/moddb.ts";

// A module's box ops (legacy's job tools): a session's box asks its module for something bound to the work it runs, such as
// the owner's supplied login for a UI review pass. The module's `box:<op>` decides from the kernel's record of the attempt
// (`ctx.call.ref`), never from what the box names, and answers a refusal, an answer, or one entry of one of its own
// declared map secrets for the kernel to release: module code never holds the secret, and the value is never logged.

const OP_MS = 20_000;
const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const Answer = z.union([
  z.strictObject({ refused: z.string().min(1).max(500) }),
  z.strictObject({ answer: z.record(z.string(), z.unknown()) }),
  z.strictObject({ release: z.strictObject({ secret: z.string().min(1).max(100), key: z.string().regex(MAP_KEY) }) }),
]);
type Reply = { status: number; body: Record<string, unknown> };
const no = (status: number, error: string): Reply => ({ status, body: { error } });
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function bindBoxOps(host: ModuleHost, vault: Vault) {
  host.registerOpNamespace("box", z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/));
  return async function boxOp(ref: AttemptRef, module: string, op: string, body: unknown): Promise<Reply> {
    const m = host.registry.modules.get(module);
    if (!m) return no(404, `no module ${module}`);
    const r = await host.workers.invoke(module, `box:${op}`, { body: isMap(body) ? body : {} }, OP_MS, { ref });
    if (!("ok" in r)) return r.error === "no_handler" ? no(404, `no job tool ${op}`) : no(502, `${module} could not answer: ${r.why.slice(0, 200)}`);
    const a = Answer.safeParse(r.value);
    if (!a.success) return no(502, `${module}'s answer is out of shape`);
    if ("refused" in a.data) return no(403, a.data.refused);
    if ("answer" in a.data) return { status: 200, body: a.data.answer };
    // Only a map secret the module itself declares with a shape, and only the shape's fields of the one entry it named.
    const { secret, key } = a.data.release;
    const fields = m.manifest.secrets?.[secret]?.shape?.fields?.map((f) => f.name);
    if (!fields?.length) return no(502, `${module} named a secret it doesn't declare as a map`);
    let map: unknown;
    try {
      map = JSON.parse(vault.get(`secrets/${module}/${secret}`) || "{}");
    } catch {
      return no(403, `${secret} isn't a JSON map: set it again`);
    }
    const entry = isMap(map) && Object.hasOwn(map, key) ? map[key] : undefined;
    if (!isMap(entry)) return no(403, `no ${secret} entry is set for ${key}`);
    const out = Object.fromEntries(fields.flatMap((f) => (typeof entry[f] === "string" && entry[f] ? [[f, entry[f]]] : [])));
    return Object.keys(out).length ? { status: 200, body: out } : no(403, `the ${secret} entry for ${key} is empty`);
  };
}
