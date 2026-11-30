// The one capability rule (docs/configuration.md "Control-plane capabilities"): every module, official, local or a
// marketplace's, has the same manifest; only the pinned product's own modules (modules/ at the product pin) may request the
// control-plane powers below, the gates themselves. A fork of an official module is an ordinary module. Pure.
import { KERNEL_ROLES } from "../../kernel/src/kinds.ts";

type Obj = Record<string, any>;
const isMap = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): unknown[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const filled = (v: unknown) => (Array.isArray(v) ? v.length > 0 : isMap(v) ? Object.keys(v).length > 0 : v != null);

/**
 * The closed list of what only a product module may request:
 * - `keys`: host access (`privileged`), merge authority (`codehost`), signed check receipts (`check_jobs`), env in the
 *   board's own process (`board_env`) and the kernel's global hooks (`checks`: a write.filed check runs on every filing of
 *   the kinds it names, any module's; a task.rubric hook receives other modules' rubrics);
 * - `providers`: the AI reviewer, model adapters (they run in the kernel) and owner channels (they speak as the owner);
 * - `roles`: the product-only kernel roles (kinds.ts KERNEL_ROLES `product`), apply and identity authority among them;
 * - `bypasses`: what skips the AI reviewer or the fence on a vendor's returns;
 * - `ownAgentsOnly`: prompts and default grants that land on other modules' agents (one limited to
 *   `when.fields.module: <itself>` is open).
 */
export const CONTROL_PLANE = {
  keys: ["privileged", "codehost", "check_jobs", "board_env", "checks"],
  providers: ["reviewer", "models", "channel"],
  roles: Object.keys(KERNEL_ROLES).filter((r) => KERNEL_ROLES[r]!.product),
  bypasses: ["connections.<name>.tools.unreviewed", "connections.<name>.returns: trusted", "writes.<kind>.floor: 0"],
  ownAgentsOnly: ["prompts", "default_grants"],
} as const;

/** Every control-plane power a module's (settings-substituted) manifest uses, each as a stable path. */
export function controlPlaneUses(name: string, def: Obj): string[] {
  const out: string[] = [];
  for (const k of CONTROL_PLANE.keys) if (filled(def[k])) out.push(k);
  for (const p of CONTROL_PLANE.providers) if (isMap(def.providers) && def.providers[p] != null) out.push(`providers.${p}`);
  const roles = isMap(def.roles) ? def.roles : {};
  for (const r of list(roles.requests).map((x) => String(x).replace(/\?$/, ""))) if ((CONTROL_PLANE.roles as readonly string[]).includes(r)) out.push(`roles.requests: ${r}`);
  for (const [c, d] of Object.entries(isMap(def.connections) ? def.connections : {})) {
    if (filled(isMap(d) && isMap(d.tools) ? d.tools.unreviewed : undefined)) out.push(`connections.${c}.tools.unreviewed`);
    if (isMap(d) && d.returns === "trusted") out.push(`connections.${c}.returns: trusted`);
  }
  for (const [k, w] of Object.entries(isMap(def.writes) ? def.writes : {})) if (isMap(w) && w.floor === 0) out.push(`writes.${k}.floor: 0`);
  // Only `when.fields.module: <itself>` keeps an entry on the module's own agents; anything else may reach others'.
  const own = (e: unknown) => isMap(e) && isMap(e.when) && isMap(e.when.fields) && e.when.fields.module === name;
  for (const k of CONTROL_PLANE.ownAgentsOnly) for (const e of list(def[k])) if (!own(e)) out.push(`${k}.${isMap(e) && e.id ? e.id : list(def[k]).indexOf(e)}: reaches other modules' agents`);
  return out;
}

/** Fails a module that isn't the product's own (`product`: read from the pinned product's modules/) and uses any of them. */
export function checkCapabilities(name: string, def: Obj, product: boolean): void {
  if (product) return;
  const uses = controlPlaneUses(name, def);
  if (uses.length) throw new Error(`module ${name}: ${uses.join(", ")} ${uses.length === 1 ? "is" : "are"} the product's own (only the pinned product's modules may request ${uses.length === 1 ? "it" : "them"})`);
}
