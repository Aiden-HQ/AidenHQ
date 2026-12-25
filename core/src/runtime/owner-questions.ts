import { HostFns } from "@aidenhq/core-sdk";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type LiveCall, type ModuleHost } from "../modhost/index.ts";
import { askQuestion, withdrawQuestion } from "../notify/index.ts";
import type { Store } from "../store/index.ts";
import { leadAgent, quietChatTask, type WorkDeps } from "../work/index.ts";

// `owner.question` / `owner.withdraw`: an official module asks the owner something with buttons, in their chat with the lead agent
// (src/notify/question.ts). Module code asks it, never an agent's run: an agent has `ask`.
export function bindOwnerQuestions(host: ModuleHost, d: { store: Store; ws: WorkspaceId; work: WorkDeps }): void {
  const power = (m: LiveCall["module"]) => m.manifest.powers?.includes("owner_questions") === true;
  const Ask = HostFns["owner.question"].args;
  host.registerHostFn(
    "owner.question",
    Ask,
    async (call, args) => {
      const a = Ask.parse(args);
      if (call.ref) throw new HostRefused("an agent's own run asks with core.ask: owner.question is for module code outside one");
      return d.store.tx(async (tx) => {
        const w = { ...d.work, tx, ws: d.ws };
        const lead = await leadAgent(tx, d.ws);
        const task = lead && (await quietChatTask(w, lead, { kind: "system" }));
        if (!task) throw new HostRefused("no lead agent is on, so there is no chat to ask in");
        const r = await askQuestion(tx, d.ws, { module: call.module.name, ...a, task });
        if ("kind" in r) throw new HostRefused(r.why);
        return r;
      });
    },
    power,
  );
  const Withdraw = HostFns["owner.withdraw"].args;
  host.registerHostFn("owner.withdraw", Withdraw, async (call, args) => d.store.tx((tx) => withdrawQuestion(tx, d.ws, { module: call.module.name, key: Withdraw.parse(args).key })), power, true);
}
