import { clipText, defineModule } from "@aidenhq/core-sdk";

// A notice on the owner's phone and desktop: the plan names `all` of the owner's devices, and the kernel fixes that to
// each stored subscription, encrypts the payload and signs VAPID itself, so this code never sees a device's keys or
// the VAPID key. The body is clipped to fit a push service's 4 KiB payload limit (verify checks the same clip).
// A notice that names a decision the owner can still make (the kernel passes it only beside the whole request) carries
// Approve and Reject: the Board's worker spends a tap as the phone's paired device, bound to the decision's digest, and
// opens the card (`#/approvals/<write>`) on a plain tap or a refused one.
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
        const d = isMap(a.decision) && str(a.decision.id) && str(a.decision.write) && str(a.decision.digest) ? a.decision : undefined;
        const decide = d && text.length <= 2400
          ? {
              title: "Approval needed",
              url: `/#/approvals/${d.write}`,
              tag: `decision:${d.id}`,
              decision: { id: d.id, digest: d.digest },
              actions: [{ action: "approve", title: "Approve" }, { action: "reject", title: "Reject" }],
            }
          : undefined;
        return { webpush: { subscription: "all", payload: { title: "Aiden", body: clipText(text, 2400), ...(typeof a.task === "string" ? { task: a.task } : {}), ...decide }, urgency: urgent ? "high" : "normal" } };
      },
    },
  },
});
