import { clipText, defineModule } from "@aidenhq/core-sdk";

// A notice on the owner's phone and desktop: the plan names `all` of the owner's devices, and the kernel fixes that to
// each stored subscription, encrypts the payload and signs VAPID itself, so this code never sees a device's keys or
// the VAPID key. The body is clipped to fit a push service's 4 KiB payload limit (verify checks the same clip).
// A decision notice names its card (`#/approvals/<write>`); while the owner can still make it from here, also its id and
// digest, and the Board's worker adds its own Approve and Reject: it spends a tap as the phone's paired device, bound to
// that digest and to this exact text, and opens the card on a plain tap or a refused one.
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export default defineModule({
  plans: {
    push: {
      send_notice: (input) => {
        const a = isMap(input) ? input : {};
        const text = typeof a.text === "string" ? a.text : "";
        if (!text.trim()) throw new Error("the notice is empty");
        const urgent = a.kind === "decision" || a.kind === "alert";
        const d = isMap(a.decision) && str(a.decision.write) ? a.decision : undefined;
        const card = d ? { title: "Approval needed", url: `/#/approvals/${String(d.write)}`, tag: `card:${String(d.write)}` } : undefined;
        const buttons = d && str(d.id) && str(d.digest) && text.length <= 2400
          ? { decision: { id: d.id, digest: d.digest } }
          : undefined;
        return { webpush: { subscription: "all", payload: { title: "Aiden", body: clipText(text, 2400), ...(typeof a.task === "string" ? { task: a.task } : {}), ...card, ...buttons }, urgency: urgent ? "high" : "normal" } };
      },
    },
  },
});
