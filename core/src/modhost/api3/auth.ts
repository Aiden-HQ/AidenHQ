import { liftKey, prependKey, replaceNode, type Transform, valueAt } from "./edit.ts";

// A connection's `auth` names its kind; an OAuth sign-in's fields sit one level up, beside it.
const KINDS = ["oauth", "secret_map", "path_token", "credential", "header"] as const;

export const authKind: Transform = {
  id: "auth-kind",
  does: "a connection's auth names its kind (none, oauth, header, secret_map, path_token, credential), with oauth's fields lifted beside it",
  run(src) {
    let out = src;
    const connections = valueAt(out, ["connections"]);
    for (const c of Object.keys(connections && typeof connections === "object" ? connections : {})) {
      const path = ["connections", c, "transport", "auth"];
      const auth = valueAt(out, path);
      if (auth === "none") out = replaceNode(out, path, "{ kind: none }");
      if (!auth || typeof auth !== "object" || "kind" in auth) continue;
      // Order matters: a secret map's entry also names its header.
      const kind = KINDS.find((k) => k in auth);
      if (kind === "oauth") out = liftKey(out, [...path, "oauth"], "kind: oauth");
      else if (kind) out = prependKey(out, path, `kind: ${kind}`);
    }
    return out;
  },
};
