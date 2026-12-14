import { z } from "zod";
import type { Capability, RequestFacts, RequestRefusal, Tier, ToolOutside } from "../kinds/index.ts";

/** Most tool calls a bound attempt makes: one `call` usage row per logical tool effect, this one included. TODO: import from limits.ts once L7 merges. */
export const BOUND_CALLS = 25;

// Tiers as audiences: `anyone` is the wider cell, `team` the more trusted asker.
/** Whether `who` (a principal's or an audience's tier) may use a cell offered at `cell`. */
export const admits = (cell: Tier, who: Tier): boolean => cell === "anyone" || who === "team";
/** Whether a cell is no wider than the ceiling `max`. */
export const within = (cell: Tier, max: Tier): boolean => cell === "team" || max === "anyone";

const notOffered = (c: RequestFacts, why?: string): RequestRefusal => ({ code: "not_offered", why: why ?? `${c.call.connection}.${c.call.tool} is not part of the service this conversation is using` });
const bounds = (why: string): RequestRefusal => ({ code: "outside_bounds", why });

/**
 * The request step under a `service` or `represent` policy (a bound run answering an outsider): only the root's own reply,
 * the task moves that stay inside its own work, and the offer's capabilities at their tier. Anything else is not offered.
 */
export function boundRule(c: RequestFacts): RequestRefusal | undefined {
  const p = c.policy;
  if (!p) return undefined;
  if (p.revoked) return { code: "request_revoked", why: "this conversation's service was switched off or narrowed" };
  if (p.agent !== c.agent) return { code: "policy_mismatch", why: "this conversation's service belongs to another agent" };
  if (c.callsReserved > BOUND_CALLS) return { code: "request_limit", why: `this run has made its ${BOUND_CALLS} tool calls` };
  if (c.call.destination !== null && c.call.destination !== p.conversation) return bounds("this goes somewhere other than the conversation the service is for");
  if (c.call.boundReply) {
    if (p.depth !== 0) return notOffered(c, "only the agent the person asked answers them, never a task it delegated");
    if (p.gate === "useful" && !c.call.gated) return notOffered(c, "this service answers only through core.answer");
    if (!c.delivery.ok) return bounds(c.delivery.why);
    return undefined;
  }
  if (c.call.connection === "core") {
    switch (c.call.tool) {
      case "answer":
        return p.gate === "useful" && p.depth === 0 ? undefined : notOffered(c);
      case "task_close":
        return c.call.scope.ownTask ? undefined : notOffered(c, "only this task itself can be closed here");
      case "task_create":
        return c.call.scope.agentChild && p.depth === 0 ? undefined : notOffered(c, "only a task for an agent under this one can be made here");
      case "task_block":
        return c.call.scope.agentChild ? undefined : notOffered(c, "only this task's own children can be waited on here");
    }
  }
  const use = p.uses.find((u) => u.name === `${c.call.connection}.${c.call.tool}`);
  if (!use || !c.outside) return notOffered(c);
  return capabilityRule(c, use, c.outside);
}

// One of the offer's capabilities: the version the policy holds is the tool's and the call's, its cell inside the tool's
// ceiling, the asker and every member of the conversation at its tier, a personal result only in a verified one-to-one, and
// the prepared arguments inside the capability's own.
function capabilityRule(c: RequestFacts, use: Capability, o: ToolOutside): RequestRefusal | undefined {
  if (use.version !== o.version || (c.call.capabilityVersion !== null && c.call.capabilityVersion !== o.version)) return bounds(`${use.name} changed since this conversation's service began`);
  if (!within(use.tier, o.max)) return bounds(`${use.name} is not offered that widely any more`);
  if (!admits(use.tier, c.policy?.principal.team ? "team" : "anyone")) return bounds(`${use.name} is only for the owner's team`);
  if (!admits(use.tier, c.audience?.floor ?? "anyone")) return bounds(`${use.name} is only for the owner's team, and someone else can read this conversation`);
  if ((use.release === "requester_only" || o.release === "requester_only") && !c.audience?.oneToOne) return bounds(`${use.name} answers only in a one-to-one conversation with the person asking`);
  if ((use.consequential || o.consequential) && c.call.ask === null) return bounds(`${use.name} changes something, so it answers one request, and this run has none`);
  const bad = argsRefusal(o, c.call.args);
  return bad ? bounds(`${use.name}: ${bad}`) : undefined;
}

/**
 * Why prepared arguments are not ones the capability accepts: outside its `args` schema, or carrying anything it does not
 * declare (what the action digest binds is all that is sent). Checked again after the module's own argument hook.
 */
export function argsRefusal(o: ToolOutside, args: unknown): string | undefined {
  if (!schemaOf(o.args)?.safeParse(args).success) return "the arguments are not ones it accepts";
  const n = normalizedArgs(o, args);
  if (n === UNENFORCEABLE || canonical(n) !== canonical(args ?? null)) return "the arguments carry something it does not declare";
  return undefined;
}

/** A schema outside the subset the kernel enforces: nothing passes it. */
export const UNENFORCEABLE: unique symbol = Symbol("unenforceable");

// The JSON Schema subset a capability's `args` and `result` may use, so validation and projection agree on which fields exist:
// no references, compositions, tuples or schema-valued `additionalProperties`. `default` is dropped (zod would fill it in).
const KEYWORDS = new Set(["type", "properties", "required", "items", "additionalProperties", "enum", "const", "description", "title", "examples", "format", "pattern", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties", "$schema", "$comment", "deprecated", "readOnly", "writeOnly", "default"]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const LITERAL_SIBLINGS = new Set(["enum", "const", "type", "description", "title", "examples", "$schema", "$comment", "deprecated", "readOnly", "writeOnly", "default"]);
// Keywords that constrain only one type: a schema using them names that type, or zod would read it as unconstrained.
const TYPED: Record<string, string[]> = {
  object: ["properties", "required", "additionalProperties", "minProperties", "maxProperties"],
  array: ["items", "minItems", "maxItems", "uniqueItems"],
  string: ["format", "pattern", "minLength", "maxLength"],
  number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
};
/** The schema as the kernel enforces it (its `default`s dropped), or null when it uses anything outside the subset. */
export function enforced(schema: unknown): Record<string, unknown> | null {
  if (!isMap(schema) || Object.keys(schema).some((k) => !KEYWORDS.has(k))) return null;
  const types: unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  if ("type" in schema && !types.every((t) => typeof t === "string" && TYPES.has(t))) return null;
  for (const [type, keys] of Object.entries(TYPED)) {
    const named = types.includes(type) || (type === "number" && types.includes("integer"));
    if (keys.some((k) => k in schema) && !named) return null;
  }
  // zod reads a literal list alone (its other constraints are dropped), and `required` only of declared properties.
  if (("enum" in schema || "const" in schema) && (("enum" in schema) === ("const" in schema) || Object.keys(schema).some((k) => !LITERAL_SIBLINGS.has(k)))) return null;
  if (Array.isArray(schema.required) && !schema.required.every((r) => typeof r === "string" && isMap(schema.properties) && Object.hasOwn(schema.properties, r))) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "default") continue;
    if (k === "properties") {
      if (!isMap(v)) return null;
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(v)) {
        const e = enforced(sub);
        if (!e) return null;
        props[name] = e;
      }
      out[k] = props;
    } else if (k === "items") {
      const e = enforced(v);
      if (!e) return null;
      out[k] = e;
    } else if (k === "additionalProperties" && typeof v !== "boolean") return null;
    else out[k] = v;
  }
  return out;
}

// A capability's `args` or `result` as zod reads it; null when it is outside the subset or zod cannot read it.
const SCHEMAS = new Map<string, z.ZodType | null>();
export function schemaOf(schema: Record<string, unknown>): z.ZodType | null {
  const key = JSON.stringify(schema);
  let s = SCHEMAS.get(key);
  if (s === undefined) {
    const e = enforced(schema);
    try {
      s = e ? z.fromJSONSchema(e) : null;
    } catch {
      s = null;
    }
    if (SCHEMAS.size > 500) SCHEMAS.clear();
    SCHEMAS.set(key, s);
  }
  return s;
}

const canonical = (v: unknown): string => JSON.stringify(sorted(v));
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : isMap(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sorted(v[k])])) : v);

/**
 * A value as the schema names it: an object keeps only the properties the schema declares (all of them when it declares
 * none), an array each item as `items` names it. What the action digest binds, and all a result releases.
 */
export function project(schema: unknown, v: unknown): unknown {
  const e = enforced(schema);
  return e ? pick(e, v) : UNENFORCEABLE;
}
function pick(schema: Record<string, unknown>, v: unknown): unknown {
  if (Array.isArray(v)) return isMap(schema.items) ? v.map((x) => pick(schema.items as Record<string, unknown>, x)) : v; // as: enforced() made every `items` a schema map
  if (!isMap(v) || !isMap(schema.properties)) return v;
  const props = schema.properties;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(props).sort()) if (Object.hasOwn(v, k) && v[k] !== undefined) out[k] = pick(props[k] as Record<string, unknown>, v[k]); // as: enforced() made every property a schema map
  return out;
}
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The resource and transition a consequential capability call acts on, from its normalized arguments: the transition the
 * arguments name (`transition`), else the capability's only one; refused when it is not one the capability declares. The
 * resource is the rest of the arguments, so one ask's action names exactly what it changes.
 */
export function actionOf(o: ToolOutside, args: unknown): { resource: string; transition: string } | { refused: string } {
  const n = normalizedArgs(o, args);
  if (n === UNENFORCEABLE) return { refused: "its arguments are declared in a form the kernel cannot bind" };
  const named = isMap(n) ? n.transition : undefined;
  const transition = named === undefined ? (o.transitions.length === 1 ? o.transitions[0] : undefined) : named;
  if (typeof transition !== "string" || !o.transitions.includes(transition)) return { refused: "the call names no transition this capability declares" };
  const rest = isMap(n) ? Object.fromEntries(Object.entries(n).filter(([k]) => k !== "transition")) : n;
  return { resource: JSON.stringify(rest ?? null), transition };
}
/** The arguments a consequential call's action digest binds: projected onto the capability's `args` schema, keys in order. */
export const normalizedArgs = (o: ToolOutside, args: unknown): unknown => project(o.args, args ?? null);
