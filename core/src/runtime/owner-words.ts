import { z } from "zod";
import { AgentId, TaskId, type WorkspaceId } from "../kinds/index.ts";
import { myChat, ownerWords } from "../loop/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkDeps } from "../work/index.ts";

// `owner.words`: a module tool that carries the owner's own message (a request filed in their words) reads it here, never from the
// agent's text. The comment is the owner's own on the call's task (or the task its write was filed on) or the agent's chat, under two hours old;
// anything else comes back as a refusal for the tool to answer.
export function bindOwnerWords(host: ModuleHost, d: { store: Store; ws: WorkspaceId; work: Pick<WorkDeps, "now" | "attests"> }): void {
  const Args = z.strictObject({ comment: z.uuid() });
  host.registerHostFn(
    "owner.words",
    Args,
    async (call, args) => {
      const a = Args.parse(args);
      const ref = call.ref;
      if (!ref) throw new HostRefused("only an agent's own call carries the owner's words");
      return d.store.tx(async (tx) => {
        // A write resumed after approval runs under another task: the one it was filed on counts too.
        const filed = call.execute ? (await tx.query("select task_id from core.writes where workspace_id = $1 and effect_key = $2", [d.ws, call.execute.effectKey])).rows[0]?.task_id : undefined;
        const on = [TaskId.parse(ref.task), ...(filed ? [TaskId.parse(filed)] : []), ...(await myChat(tx, d.ws, AgentId.parse(ref.agent)))];
        const words = await ownerWords({ ...d.work, tx, ws: d.ws }, a.comment, on, true);
        if ("kind" in words) return words;
        const owner = (await tx.query("select email from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null order by id limit 1", [d.ws])).rows[0]?.email;
        return { id: words.id, body: words.body, owner: typeof owner === "string" ? owner : null };
      });
    },
    (m) => m.manifest.owner_words === true,
  );
}
