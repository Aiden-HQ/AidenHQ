import { WriteId } from "../../kinds/index.ts";
import { error, ok, refOf, type Handler } from "../core-kit.ts";

// Settling an unknown write the kernel could not confirm: the owning agent's read-back, or the owner's word (`unverifiable`);
// a workspace-only tool stays unconfirmed without asking the owner.

const writeSettle: Handler<"write_settle"> = async ({ e, a, name }, p) => {
  const settle = e.settleWrite;
  if (!settle) return error("not_wired", "settling writes is not wired in this build");
  const r = await a.step(name, () => settle(refOf(a), WriteId.parse(p.write), p.outcome, p.evidence));
  if ("kind" in r) return error(r.code, r.why);
  return ok(r.outcome === "delivered" ? "Settled: the write is recorded as delivered." : r.outcome === "unconfirmed" ? "Recorded: this internal write stays unconfirmed; the owner is not asked." : "The owner is asked whether the write arrived.");
};

export const WRITE_HANDLERS = { write_settle: writeSettle };
