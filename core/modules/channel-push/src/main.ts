import { clipText, defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";

// A notice on the owner's phone and desktop: the plan names `all` of the owner's devices, and the kernel fixes that to
// each stored subscription, encrypts the payload and signs VAPID itself, so this code never sees a device's keys or
// the VAPID key. The body is clipped to fit a push service's 4 KiB payload limit (verify checks the same clip).
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export default defineModule({
  ops: { legacy_import: legacyImport },
  plans: {
    push: {
      send_notice: (input) => {
        const a = isMap(input) ? input : {};
        const text = typeof a.text === "string" ? a.text : "";
        if (!text.trim()) throw new Error("the notice is empty");
        const urgent = a.kind === "decision" || a.kind === "alert";
        return { webpush: { subscription: "all", payload: { title: "Aiden", body: clipText(text, 2400), ...(typeof a.task === "string" ? { task: a.task } : {}) }, urgency: urgent ? "high" : "normal" } };
      },
    },
  },
});
