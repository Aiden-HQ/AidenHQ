import { removeKey, type Transform, valueAt } from "./edit.ts";

const keysOf = (v: unknown) => Object.keys(v && typeof v === "object" ? v : {});

// Keys nothing read in module API 2: a routine's `wake`, `when` and `webhook`, and a setting's `editable`.
export const deadKeys: Transform = {
  id: "dead-keys",
  does: "remove routine wake/when/webhook and setting editable, which nothing read",
  run(src) {
    let out = src;
    for (const r of keysOf(valueAt(out, ["routines"]))) for (const k of ["wake", "when", "webhook"]) out = removeKey(out, ["routines", r, k]);
    for (const s of keysOf(valueAt(out, ["settings"]))) out = removeKey(out, ["settings", s, "editable"]);
    return out;
  },
};
