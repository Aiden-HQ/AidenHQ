// A tool's input schema as the Codex harness can convert it. The harness silently drops a tool whose schema it can't convert,
// so every tools/list answer a job receives (and what the setup cache stores) is normalised here, and `unresolvedRef` names a
// tool this leaves with a dangling `$ref`.

const MAPS = ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas", "dependencies"];
const LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SINGLES = ["additionalProperties", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems", "contentSchema"];
/** Keywords whose values are data, not schemas: a `$ref` field in them is not a reference. */
const DATA = new Set(["examples", "default", "const", "enum"]);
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
  if (Array.isArray(schema.items) && schema.items.length) {
    const members = (schema.items as unknown[]).map(normaliseToolSchema);
    const n = members.length;
    const closed = schema.additionalItems === false || (typeof schema.maxItems === "number" && schema.maxItems <= n);
    if (!closed) members.push(isObject(schema.additionalItems) ? normaliseToolSchema(schema.additionalItems) : {});
    const seen = new Set<string>();
    const forms = members.filter((m) => { const k = JSON.stringify(m); return !seen.has(k) && !!seen.add(k); });
    if (schema.additionalItems === false) out.maxItems = typeof schema.maxItems === "number" ? Math.min(schema.maxItems, n) : n;
    out.items = forms.length === 1 ? forms[0] : { anyOf: forms };
    delete out.additionalItems;
  } else if (schema.items !== undefined) out.items = normaliseToolSchema(schema.items);
  for (const k of MAPS) if (isObject(out[k])) out[k] = Object.fromEntries(Object.entries(out[k] as object).map(([name, v]) => [name, normaliseToolSchema(v)]));
  for (const k of LISTS) if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).map(normaliseToolSchema);
  for (const k of SINGLES) if (isObject(out[k])) out[k] = normaliseToolSchema(out[k]);
  return out;
}

/** The first local `$ref` in the schema that points at nothing in it, if any. */
export function unresolvedRef(schema: unknown): string | undefined {
  const resolves = (ref: string) => {
    let at: unknown = schema;
    for (const seg of ref.slice(1).split("/").slice(1)) {
      if (!at || typeof at !== "object") return false;
      let key = seg;
      try { key = decodeURIComponent(seg); } catch { return false; }
      at = (at as Record<string, unknown>)[key.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    return at !== undefined;
  };
  // `names`: v is a map of schemas by name (`properties` and the like), so its keys are names, never keywords.
  const find = (v: unknown, names = false): string | undefined => {
    if (Array.isArray(v)) return v.map((x) => find(x)).find(Boolean);
    if (!isObject(v)) return undefined;
    if (!names && typeof v.$ref === "string" && v.$ref.startsWith("#") && !resolves(v.$ref)) return v.$ref;
    return Object.entries(v).map(([k, x]) => (!names && DATA.has(k) ? undefined : find(x, !names && MAPS.includes(k)))).find(Boolean);
  };
  return find(schema);
}
