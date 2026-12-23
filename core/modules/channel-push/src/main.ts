import { clipText, defineModule, isMap } from "@aidenhq/core-sdk";

// A notice on the owner's phone and desktop: the plan names `all` of the owner's devices, and the kernel fixes that to
// each stored subscription, encrypts the payload and signs VAPID itself, so this code never sees a device's keys or
// the VAPID key. The body is clipped to fit a push service's 4 KiB payload limit (verify checks the same clip).
// A decision notice names its card (`#/approvals/<write>`); while the owner can still make it from here, also its id and
// digest, and the Board's worker adds its own Approve and Reject: it spends a tap as the phone's paired device, bound to
// that digest and to this exact text, and opens the card on a plain tap or a refused one.
// The Board page a tap opens: only an address on the Board itself.
const pageOf = (page: unknown) => (typeof page === "string" && page.startsWith("#/") ? { url: `/${page}` } : {});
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
        // A module's question names itself and its buttons (none where only the Board answers), which the Board's worker draws; how it ended replaces it by its tag.
        const q = isMap(a.question) && str(a.question.id) && Array.isArray(a.question.options) ? { id: a.question.id, options: a.question.options.filter(str) } : undefined;
        const asks = q ? { title: "Needs your answer", tag: `question:${q.id}`, ...(q.options.length ? { question: q } : {}) } : {};
        const page = pageOf(a.page);
        // Without a card, a tap opens the task the notice is about.
        const task = str(a.task) ? { task: a.task, url: `/#/t/${a.task}` } : {};
        return { webpush: { subscription: "all", payload: { title: "Aiden", body: clipText(text, 2400), ...task, ...card, ...buttons, ...page, ...asks }, urgency: urgent ? "high" : "normal" } };
      },
      settle_question: (input) => {
        const a = isMap(input) ? input : {};
        if (!str(a.text) || !str(a.ended) || !isMap(a.question) || !str(a.question.id)) throw new Error("a question's end names the question");
        return { webpush: { subscription: "all", payload: { title: a.ended, body: clipText(a.text, 2400), tag: `question:${a.question.id}`, silent: true, ...pageOf(a.page) }, urgency: "high" } };
      },
    },
  },
});
