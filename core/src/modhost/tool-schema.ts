// A tool's input schema in a form every model provider converts. Copied from kernel/src/tool-schema.ts
// (`normaliseToolSchema`), written without casts.

const MAPS = ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"];
const LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SINGLES = ["additionalProperties", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems", "contentSchema"];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A draft-07 tuple's array-form `items` becomes one schema: the member itself when all members are equal, else `anyOf` of them,
 * with the rest schema (or `{}` when the tuple is open) as one more branch. A tuple is closed when `additionalItems` is false
 * or its own `maxItems` is no greater than its member count. Recurses through every keyword that holds a schema. Anything that
 * isn't a schema object is returned unchanged.
 */
export function normaliseToolSchema(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = { ...schema };
  const items = schema.items;
  if (Array.isArray(items) && items.length) {
    const members: unknown[] = items.map(normaliseToolSchema);
    const n = members.length;
    const closed = schema.additionalItems === false || (typeof schema.maxItems === "number" && schema.maxItems <= n);
    if (!closed) members.push(isObject(schema.additionalItems) ? normaliseToolSchema(schema.additionalItems) : {});
    const seen = new Set<string>();
    const forms = members.filter((m) => {
      const k = JSON.stringify(m);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (schema.additionalItems === false) out.maxItems = typeof schema.maxItems === "number" ? Math.min(schema.maxItems, n) : n;
    out.items = forms.length === 1 ? forms[0] : { anyOf: forms };
    delete out.additionalItems;
  } else if (items !== undefined) out.items = normaliseToolSchema(items);
  for (const k of MAPS) {
    const v = out[k];
    if (isObject(v)) out[k] = Object.fromEntries(Object.entries(v).map(([name, x]) => [name, normaliseToolSchema(x)]));
  }
  for (const k of LISTS) {
    const v = out[k];
    if (Array.isArray(v)) out[k] = v.map(normaliseToolSchema);
  }
  for (const k of SINGLES) if (isObject(out[k])) out[k] = normaliseToolSchema(out[k]);
  return out;
}
