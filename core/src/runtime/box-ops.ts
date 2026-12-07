import { z } from "zod";
import type { AttemptRef } from "../kinds/index.ts";
import type { ModuleHost, Vault } from "../modhost/index.ts";
import { authorize, type LimitsOf } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";

// A module's box ops (legacy's job tools): a session's box asks its module for something bound to the work it runs, such as
// the owner's supplied login for a UI review pass. The module's `box:<op>` decides from the kernel's record of the attempt
// (`ctx.call.ref`, and the markers of the asking task when the system filed it, never an agent), never from what the box
// names, and answers a refusal, an answer, or one entry of one of its own `box: true` map secrets for the kernel to
// release: module code never holds the secret, and the value is never logged.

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

// A box op acts under the grant that opened the box: authorized as the session's `code.code_session` call by the attempt that
// holds the task, in one transaction held while the module answers, so a revocation waits on the op (its grant row is read
// `for share`) and never lands between the check and a write the op makes.
const SESSION = { connection: "code", tool: "code_session" };
type Loaded = NonNullable<ReturnType<ModuleHost["registry"]["modules"]["get"]>>;

export function bindBoxOps(host: ModuleHost, vault: Vault, store: Store, limits: LimitsOf) {
  host.registerOpNamespace("box", z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/));
  return async function boxOp(ref: AttemptRef, module: string, op: string, body: unknown): Promise<Reply> {
    // The module host serves one workspace: a session of another never reaches its modules, store or vault.
    if (ref.ws !== host.registry.ws) return no(404, `no module ${module}`);
    const m = host.registry.modules.get(module);
    if (!m) return no(404, `no module ${module}`);
    return store.tx(async (tx) => {
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ref.ws, ref.task]);
      const az = await authorize(tx, ref, SESSION, await limits(tx, ref.ws));
      if (az.kind === "refused") return no(403, az.why);
      return answer(tx, ref, m, module, op, body);
    });
  };
  async function answer(tx: Tx, ref: AttemptRef, m: Loaded, module: string, op: string, body: unknown): Promise<Reply> {
    // An agent's task_create may set any marker: only a task the system filed (a module's subscriber, a schedule) speaks by its markers.
    const { rows } = await tx.query(
      `select m.marker from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
       where m.workspace_id = $1 and m.task_id = $2 and t.created_by->>'kind' = 'system' order by m.marker`,
      [ref.ws, ref.task],
    );
    const task = { markers: rows.map((x) => String(x.marker)) };
    const r = await host.workers.invoke(module, `box:${op}`, { body: isMap(body) ? body : {}, task }, OP_MS, { ref });
    if (!("ok" in r)) return r.error === "no_handler" ? no(404, `no job tool ${op}`) : no(502, `${module} could not answer: ${r.why.slice(0, 200)}`);
    const a = Answer.safeParse(r.value);
    if (!a.success) return no(502, `${module}'s answer is out of shape`);
    if ("refused" in a.data) return no(403, a.data.refused);
    if ("answer" in a.data) return { status: 200, body: a.data.answer };
    // Only a map secret the module itself declares for boxes, and only the shape's fields of the one entry it named.
    const { secret, key } = a.data.release;
    const declared = m.manifest.secrets?.[secret];
    const fields = declared?.box === true ? declared.shape?.fields?.map((f) => f.name) : undefined;
    if (!fields?.length) return no(502, `${module} named a secret it doesn't declare as a box map`);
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
  }
}
