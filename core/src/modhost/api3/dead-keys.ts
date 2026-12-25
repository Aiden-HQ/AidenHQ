import { removeKey, type Transform, valueAt } from "./edit.ts";

const keysOf = (v: unknown) => Object.keys(v && typeof v === "object" ? v : {});

// Keys nothing read in module API 2: a routine's `wake`, `when` and `webhook`, a setting's `editable`, and a sign-in route's
// `https_only: false`. `https_only: true` stays for its author to settle: module API 3 has no https-only sign-in.
export const deadKeys: Transform = {
  id: "dead-keys",
  does: "remove routine wake/when/webhook, setting editable and sign-in route https_only: false, which nothing read",
  run(src) {
    let out = src;
    for (const r of keysOf(valueAt(out, ["routines"]))) for (const k of ["wake", "when", "webhook"]) out = removeKey(out, ["routines", r, k]);
    for (const s of keysOf(valueAt(out, ["settings"]))) out = removeKey(out, ["settings", s, "editable"]);
    const signins = valueAt(out, ["signins"]);
    for (let i = Array.isArray(signins) ? signins.length - 1 : -1; i >= 0; i--) if (valueAt(out, ["signins", i, "route", "https_only"]) === false) out = removeKey(out, ["signins", i, "route", "https_only"]);
    return out;
  },
};
