// primer.reply (module.yaml writes.reply), the executor side: a reply on a comment thread (primer_reply_to_thread) or marking it resolved (primer_resolve_thread); a `body` is a reply, none resolves. A reply is shown to everyone who can read the document, so it is Tier 1 (AI reviewer) only when this agent published the document on this task (owners.ts) AND the document's comments (primer_get_comments' `comments`, or `live.comments`, parsed as data) hold a comment whose `thread_id` is exactly that thread; an unparseable answer or no exact match is Tier 2. The document_id is for this check only: the upstream tools take just the thread.
// The card names the thread without ids: the document's title and the thread's first comment (lookup.ts), so two cards are told apart.
import type { Executor } from "@aidenhq/sdk/executor";
import { agentOf, agentOfArgs, type PrimerAgent } from "./agent.js";
import { fileOwners, type Owners } from "./owners.js";
import { few, threadOf, type Call as Lookup } from "./lookup.js";

type Call = Lookup;
export type Reply = { document_id: string; thread_id: string; body?: string; agent?: PrimerAgent };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function normaliseReply(a: any): Reply {
  const thread_id = str(a?.thread_id ?? a?.threadId);
  const document_id = str(a?.document_id ?? a?.documentId);
  if (!thread_id || !document_id) throw new Error("a reply needs a document_id and a thread_id");
  const body = str(a?.body);
  return { document_id, thread_id, ...(body ? { body } : {}) };
}

export function replier(call: Call, owners: Owners = fileOwners()): Executor {
  return {
    async plan(req) {
      const args = normaliseReply(req.args);
      // The acting agent travels in the record's args, so execute can send Primer-Agent on every write it makes. A record
      // filed before that attribute existed must replan exactly as filed, or the kernel reads the approved write as stale.
      const acting = req.revalidate === true ? agentOfArgs(req.args?.agent) : agentOf(req.requester);
      if (acting) args.agent = acting;
      const agent = req.requester?.agent;
      const owner = owners.get(args.document_id);
      // The comment check is this plan's Tier answer and its card's target: one bounded read (comments on the latest version,
      // and a live document's own threads), reused when the kernel plans the record again.
      const thread = await threadOf(call, args.document_id, args.thread_id, req.revalidate === true, req.requester);
      // Revalidation is the kernel re-planning an approved record to compare it (writes.ts runOnce); the tier was decided at
      // filing and is not decided again, so this plan keeps the filed decision rather than raising on a read it didn't make.
      const deciding = req.revalidate !== true;
      const document = owner && agent && owner.agent === agent && owner.task === req.task && thread.has ? args.document_id : undefined;
      const raise = deciding && !document ? { raise: { tier: 2 as const, rule: "primer-reply-not-own", reason: "a reply on a thread the owners map and the document's comments don't show on a document this agent published on this task" } } : {};
      // The write acts on the thread, not on the document the request names (Primer's tool takes only the thread id). So the
      // card names a document only when the read found the thread in it: a request naming document A and a thread on another
      // must not card A's title, or the owner would approve what reads like a change to A.
      const named = thread.title ? `"${thread.title}"` : "the document the request names";
      const card = thread.has
        ? {
            what: args.body ? `a reply on a thread in ${named}` : `resolving a thread in ${named}`,
            changes: args.body
              ? `Posts this reply on the comment thread${thread.excerpt ? ` “${thread.excerpt}”` : ""}: everyone who can read ${named} sees it: “${few(args.body, 300)}”`
              : `Marks the comment thread${thread.excerpt ? ` “${thread.excerpt}”` : ""} resolved.`,
          }
        : {
            // The thread is real but not in the named document: say so, rather than name a document it isn't on.
            what: args.body ? `a reply on a thread ${named} does not show` : `resolving a thread ${named} does not show`,
            changes: `${args.body ? `Posts this reply on the comment thread (${named} doesn't show it: the thread is on another document this request doesn't name), which everyone who can read that document sees: “${few(args.body, 300)}”` : `Marks a comment thread resolved that ${named} doesn't show (the thread is on another document this request doesn't name).`}`,
          };
      return {
        args,
        targets: { thread: args.thread_id, document: args.document_id },
        facts: { body: args.body ?? "", doc: document ?? "" },
        ...raise,
        card,
      };
    },
    async execute(rec) {
      const a = normaliseReply(rec.args);
      const acting = agentOfArgs(rec.args?.agent);
      const r = await (a.body ? call("primer_reply_to_thread", { thread_id: a.thread_id, body: a.body }, a.document_id, acting) : call("primer_resolve_thread", { thread_id: a.thread_id }, a.document_id, acting))
        .catch((e: Error) => ({ text: `outcome unknown (${e.message}): read the thread on Primer before replying again`, isError: true }));
      return r.isError ? { ok: false, text: r.text.slice(0, 2000) } : { ok: true, text: a.body ? `Replied on thread ${a.thread_id}.` : `Resolved thread ${a.thread_id}.` };
    },
  };
}
