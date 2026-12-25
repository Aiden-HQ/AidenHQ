import { isMap } from "./util.ts";

// Module API 2's manifest, read by a module API 3 kernel for one deprecation window ([R:design.module-api]): every shape
// module API 3 moved has one mechanical translation, so a local or third-party module its owner has not migrated yet loads
// as it did. What has no safe translation (a bad settings declaration, an official-only rule, an event handler that calls
// out) is refused or fails visibly as module API 3 says. The codemod (core/scripts/codemod-api3.ts) makes the same moves in
// the manifest's own text, for good.

type Obj = Record<string, unknown>;
const entries = (v: unknown): [string, unknown][] => (isMap(v) ? Object.entries(v) : []);

// `auth: none`, `{ oauth: {...} }` and the key forms become a union on `kind`.
function authOf(a: unknown): unknown {
  if (a === "none") return { kind: "none" };
  if (!isMap(a) || "kind" in a) return a;
  if (isMap(a.oauth)) return { kind: "oauth", ...a.oauth };
  for (const kind of ["secret_map", "path_token", "credential"] as const) if (kind in a) return { kind, ...a };
  return "header" in a ? { kind: "header", ...a } : a;
}

const RECIPE_KEYS = ["needs", "uses", "web_search", "group", "sample"] as const;

/** A module API 2 manifest as module API 3 reads it; a manifest already in the new form comes back as it was. */
export function fromApi2(raw: Obj): Obj {
  const m: Obj = { ...raw };
  if (isMap(m.connections)) {
    m.connections = Object.fromEntries(
      entries(m.connections).map(([name, c]) => {
        if (!isMap(c) || !isMap(c.transport) || !("auth" in c.transport)) return [name, c];
        return [name, { ...c, transport: { ...c.transport, auth: authOf(c.transport.auth) } }];
      }),
    );
  }
  // The `code` tools module API 3 retired (`push`, `push_reviewed`) leave an agent's explicit grant list, so the rest of it still resolves.
  if (isMap(m.agents)) {
    m.agents = Object.fromEntries(
      entries(m.agents).map(([k, a]) => {
        if (!isMap(a) || !isMap(a.connections)) return [k, a];
        const kept = entries(a.connections).flatMap(([c, g]): [string, unknown][] => {
          if (!/^code\??$/.test(c) || !Array.isArray(g)) return [[c, g]];
          const left = g.filter((t) => t !== "push" && t !== "push_reviewed");
          return left.length || !g.length ? [[c, left]] : [];
        });
        return [k, { ...a, connections: Object.fromEntries(kept) }];
      }),
    );
  }
  // `calls`: the tool lists that sat beside `as`, `paused_by` and `migrate_from` move under `tools`.
  // (A connection named `tools` held a list there; the new form's `tools` is a map.)
  if (isMap(m.calls) && !isMap(m.calls.tools)) {
    const { as, paused_by, migrate_from, ...tools } = m.calls;
    m.calls = {
      ...(as === undefined ? {} : { as }),
      ...(paused_by === undefined ? {} : { paused_by }),
      ...(migrate_from === undefined ? {} : { migrate_from }),
      ...(Object.keys(tools).length ? { tools } : {}),
    };
  }
  // A recipe's top-level keys move under one `recipe:` block.
  if (m.kind === "recipe" && !("recipe" in m)) {
    const recipe: Obj = {};
    for (const k of RECIPE_KEYS) if (k in m) (recipe[k] = m[k], delete m[k]);
    delete m.kind;
    m.recipe = recipe;
  }
  // Keys nothing read: a routine's wake, when and webhook, a setting's editable, and a sign-in route's `https_only: false`.
  // `https_only: true` held a sign-in off a plain-http Board, which module API 3 doesn't do: it stays, so the module is refused naming it.
  if (isMap(m.routines)) m.routines = Object.fromEntries(entries(m.routines).map(([k, r]) => [k, isMap(r) ? omit(r, ["wake", "when", "webhook"]) : r]));
  if (isMap(m.settings)) m.settings = Object.fromEntries(entries(m.settings).map(([k, s]) => [k, isMap(s) ? omit(s, ["editable"]) : s]));
  if (Array.isArray(m.signins)) m.signins = m.signins.map((s) => (isMap(s) && isMap(s.route) && s.route.https_only === false ? { ...s, route: omit(s.route, ["https_only"]) } : s));
  return m;
}

const omit = (o: Obj, keys: string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
