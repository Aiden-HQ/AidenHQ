// The contract of a module's event subscriber: what it may return (the `Effect` union) and what a notice to the owner may say.
// The kernel applies both (core/src/work/subscribe/effects.ts, core/src/events/index.ts).
import { z } from "zod";

/**
 * What an agent, a module or the kernel tells the owner. `decision` needs their call, `alert` something wrong now and
 * `report` one they scheduled; these go at once. `done` (a finished result) and `info` (news) wait for their digest. `reply`
 * is an agent's answer on its chat, back to the channel the owner asked on: only the kernel records one (`AgentNotice`).
 * `dedupe_key`: one notice per key on the same task within 10 minutes (default: the same words about the same task). `questions`: options
 * the owner may pick from, which a channel may render.
 */
export const NOTICE_KINDS = ["decision", "done", "info", "alert", "report", "reply"] as const;
export const OwnerNotice = z.strictObject({
  kind: z.enum(NOTICE_KINDS),
  text: z.string().trim().min(1).max(4_000),
  dedupe_key: z.string().min(1).max(200).optional(),
  questions: z.array(z.string().trim().min(1).max(200)).min(1).max(5).optional(),
  // A `reply`'s connection: the one the owner asked on, whose channel it goes to first.
  via: z.string().min(1).max(200).optional(),
  // A `reply`'s conversation: the source chat it answers (a Slack thread), so it goes there and not to the main timeline.
  channel: z.string().min(1).max(200).optional(),
  thread: z.string().min(1).max(200).optional(),
  // The entry point the conversation came in by (`slack:app:<id>`): a thread answered as that app's bot, the one in the chat.
  entry: z.string().min(1).max(200).optional(),
  // The pending owner decision the kernel announces (`decision.opened`); only the core's own notices carry one.
  decision: z.uuid().optional(),
  // What the notice is about, set by the core (`connection:<name>`): the digest leaves out a held line whose subject the
  // owner was already alerted about.
  subject: z.string().min(1).max(200).optional(),
});
export type OwnerNotice = z.infer<typeof OwnerNotice>;
/** What an agent's `notify` or a module's may say: every kind but the kernel's `reply`, and never a decision to answer. */
export const AgentNotice = OwnerNotice.omit({ via: true, channel: true, thread: true, entry: true, decision: true, subject: true }).extend({ kind: z.enum(["decision", "done", "info", "alert", "report"]) });

// What a module subscriber may return: a closed union, every member bound to the position of the event that caused it,
// whose sender and authority the kernel takes from the log, never from the module.
const position = z.string().regex(/^\d+$/);
const OfPositions = z.array(position).min(1).max(100);
const FilingKey = z.string().min(3).max(500);
// A file a source could not provide for the task it files, named with why: the task records the limitation.
const OmittedFile = z.strictObject({ name: z.string().min(1).max(200), why: z.string().min(1).max(500) });
/** The union over a task id's schema: the SDK's is a plain uuid, the kernel's brands it as it parses. */
export function effectOf<T extends z.ZodType<string>>(task: T) {
  return z.discriminatedUnion("kind", [
    // Without `task`, the standing task of the agent's event routine `routine` (`<module>.<routine>`), or of its one event
    // subscription when it names none.
    // `of`: the source events this work is for (earlier deliveries to this module): it carries the lowest of their verified
    // authorities, read from the log, instead of the triggering event's (a dispatcher's tick or `.due` is the system's).
    z.strictObject({ kind: z.literal("enqueue"), position, agent: z.string().min(1), task: task.optional(), routine: z.string().min(1).optional(), body: z.unknown(), of: OfPositions.optional() }),
    // `prefer: "fleet_ops"`: the agent of the module providing fleet_ops (the settler) while one is on, else `agent`.
    // `owner: true` in place of `agent`: the workspace owner's task. `key`: the module's filing (C4): a task already carrying it
    // as a filing comes back (open, or in any status with `dedupe_closed`) and nothing new is made; `evidence` rides on it.
    // `reconcile: true` updates the existing open task's body and priority and the producer's filing evidence when they differ.
    // `attach` (with `key`): the filing goes onto the open task carrying the filing `attach` instead, as evidence (`role`
    // 'owner' only for a module that closes that task's label). `labels`, `priority`: set with the task.
    // `files`: keys of files a source staged for this task (`files.stage`), attached to it; `omitted`: files the source could
    // not stage, named with why, which the task records as a limitation.
    // `reads`: the task can only read, with these tools (`<connection>.<tool>`, `core.<tool>`) of its agent's own: every write,
    // send, delegation, web read, repository and command of its runs is refused in code, for as long as the task lives. Its
    // answer is the run's last message (`tasks.answer`). For work whose words come from people the owner doesn't answer for.
    z.strictObject({ kind: z.literal("create_task"), position, agent: z.string().min(1).optional(), owner: z.literal(true).optional(), prefer: z.literal("fleet_ops").optional(), title: z.string().min(1).max(500), body: z.string().max(100_000).optional(), markers: z.array(z.string().min(1).max(500)).max(20).optional(), key: FilingKey.optional(), dedupe_closed: z.literal(true).optional(), reconcile: z.literal(true).optional(), evidence: z.record(z.string(), z.unknown()).optional(), attach: z.union([FilingKey, z.strictObject({ task })]).optional(), role: z.enum(["owner", "evidence"]).optional(), labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(), priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(), files: z.array(z.string().min(1).max(200)).min(1).max(10).optional(), omitted: z.array(OmittedFile).min(1).max(100).optional(), reads: z.array(z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/, "a tool as <connection>.<tool>")).max(50).optional(), of: OfPositions.optional() })
      .refine((e) => (e.agent === undefined) !== (e.owner === undefined), "a task names one assignee: `agent` or `owner: true`")
      .refine((e) => (e.attach === undefined && e.role === undefined) || e.key !== undefined, "`attach` and `role` go with a `key`")
      .refine((e) => e.reconcile === undefined || e.key !== undefined, "`reconcile` needs a `key`")
      .refine((e) => typeof e.attach !== "object" || (e.files === undefined && e.omitted === undefined), "`files` and `omitted` go with a new task or a repeated filing, not an adoption")
      .refine((e) => e.reads === undefined || (e.agent !== undefined && e.attach === undefined && e.reconcile === undefined && e.files === undefined && e.omitted === undefined), "`reads` goes with a new agent task: no `owner`, `attach`, `reconcile`, `files` or `omitted`"),
    // `open_only`: the note lands only while the task is open (checked under its lock); a closed task refuses it and the module
    // hears so as its own `comment.outcome` event (`{ position, task, outcome: "refused", why }`).
    // `of` (here, on `comment_marked` and on `create_task`): the source events the note is for, whose request policy it carries.
    // `wake`: the module's own wait ended on this task, so a one-run task its run auto-closed reopens for the news it waited on. It is
    // a hint, not proof: the kernel still requires its own unconsumed `one-run-close` marker, which the first reopening comment consumes.
    z.strictObject({ kind: z.literal("comment"), position, task, body: z.string().min(1).max(100_000), open_only: z.literal(true).optional(), wake: z.literal(true).optional(), files: z.array(z.string().min(1).max(200)).min(1).max(10).optional(), omitted: z.array(OmittedFile).min(1).max(100).optional(), of: OfPositions.optional() }),
    // The same words, once, on each open task (open or waiting on the owner) carrying any of `markers`, the module's own key for the work: none is no error.
    z.strictObject({ kind: z.literal("comment_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000), of: OfPositions.optional() }),
    // Ends each open task carrying any of `markers` that this module's own subscriber filed (create_task): cancelled, its run
    // superseded and its computer stopped, with `body` as a notice that wakes no one. Any other task with the marker is left be,
    // and so is one waiting on a delivery whose outcome is unknown. `unarmed_item` (the `item` of the `task.unarmed` event being
    // answered): each task closes only while that item is still its newest work item and still unarmed (finished idle, or parked), checked under the task's
    // lock; otherwise it stays open (no event, no error: input arrived since, and its run's start reaches the module).
    z.strictObject({ kind: z.literal("close_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000), unarmed_item: z.string().min(1).max(500).optional() }),
    // Ends the open task carrying the filing `key`, when this module filed it (role 'owner') or its manifest's `closes_labelled`
    // names one of the task's labels; `body` is a notice that wakes no one. A delivery wait still unknown keeps it, as above.
    z.strictObject({ kind: z.literal("close_keyed"), position, key: FilingKey, as: z.enum(["done", "cancelled"]).default("cancelled"), body: z.string().min(1).max(100_000) }),
    // The owner's own reply from a source (a Slack tap), authored as the event's attested owner: refused unless that event
    // carries owner authority. With `wait`, it answers only that wait while the task still waits on it; without, it never
    // answers a question the task is waiting on the owner for. `exact` (a button's press): it answers that wait only while the task waits on it, and a question since answered refuses it. Its outcome comes back to the module alone, as its own `reply.outcome`
    // event (`{ position, task, outcome: "applied" | "refused", why? }`). With `agent` (a key) in place of `task`, it is the
    // owner's chat message to that agent, on its chat task, as the Board's chat posts it. `passed` is someone else's text
    // the owner passed on (a forward): it lands first, as its own comment from the connection, not the owner, so it is fenced.
    // `files`: keys of files this module's source staged for this message (`files.stage`), attached to the task with it.
    // `conversation`: where the message came from (the router's key, channel, thread root and link), which the chat it lands on
    // and the answer's notice both take; absent, the effect adds no conversation of its own.
    z.strictObject({ kind: z.literal("reply"), position, task: task.optional(), agent: z.string().min(1).optional(), wait: z.string().min(1).optional(), exact: z.literal(true).optional(), body: z.string().min(1).max(100_000), passed: z.string().min(1).max(100_000).optional(), files: z.array(z.string().min(1).max(200)).min(1).max(10).optional(), conversation: z.object({ key: z.string().min(1).max(500), channel: z.string().min(1).max(200).optional(), thread: z.string().min(1).max(200).optional(), url: z.string().min(1).max(1_000).optional() }).optional() }),
    // A line to the owner where they wrote (the event's own connection, as a reply notice): a voice note's transcript, or
    // why a file didn't come through. Only for an attested owner's event, once per event and ordinal.
    z.strictObject({ kind: z.literal("say"), position, text: z.string().min(1).max(4_000) }),
    // The owner's own button on a decision the channel showed (Telegram's Approve and Reject): decided as the owner through the
    // same tap path a phone's is, bound to the decision's digest (its first 16 or more characters) and to the notification
    // text the button sat under (`shown`). `all`: every decision this channel delivered no later than `before` that still waits and showed its whole request, each on its own
    // digest. `quoted`: the owner quoted the notification itself (WhatsApp's group), which stands for the text the button would name. Refused unless the event carries owner authority; how it went is told to the owner on that channel.
    z.strictObject({ kind: z.literal("decide"), position, answer: z.enum(["approve", "reject"]), decision: z.uuid().optional(), digest: z.string().min(16).max(64).optional(), shown: z.string().max(8_000).optional(), all: z.literal(true).optional(), before: z.number().int().positive().optional(), quoted: z.strictObject({ at: z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/), id: z.string().min(1).max(200) }).optional() }),
    // The owner's tap on a button of a module's question the channel showed (`owner.question`): answered as the owner, bound to the
    // question, its option's place, the button's words as shown (`label`) and the text it sat under. Refused unless the event carries owner authority; the owner is told only when it did not count.
    z.strictObject({ kind: z.literal("answer"), position, question: z.uuid(), option: z.number().int().min(0).max(2), label: z.string().max(100), shown: z.string().max(8_000) }),
    // The owner's own `/stop` from a source: stops the live run on that agent's chat task (never another task), under the same
    // owner attestation as `reply`. Its outcome comes back to the module alone, as its own `stop.outcome` event
    // (`{ position, task, outcome: "stopped" | "idle" | "refused", why? }`).
    z.strictObject({ kind: z.literal("stop"), position, agent: z.string().min(1) }),
    z.strictObject({ kind: z.literal("emit"), position, event: z.string().min(1).max(200), body: z.unknown() }),
    // A line to the owner from the module itself (monitoring's critical alert), once per event and ordinal: modules'
    // notify_owner. A module with no agent of its own has no `calls.as` to send `core.notify` as.
    z.strictObject({ kind: z.literal("notify"), position, notice: AgentNotice }),
    // With `ref`, how the call ended comes back to the module alone, as its own `call.outcome` event (`{ position, ref, connection,
    // tool, outcome: "delivered" | "failed" | "refused" | "unknown", why? }`), so the module records the outcome of that call.
    // `key`: a stable write identity for a call repeated across events (a retried filing); the same key reuses its write and effect key, while each event still has its own receipt.
    z.strictObject({ kind: z.literal("call"), position, connection: z.string().min(1), tool: z.string().min(1), args: z.unknown(), ref: z.string().min(1).max(200).optional(), key: z.string().min(3).max(200).optional(), of: OfPositions.optional() }),
  ]);
}
export const Effect = effectOf(z.uuid());
/** What a subscriber returns, before the kernel fills defaults (`close_keyed`'s `as`). */
export type Effect = z.input<typeof Effect>;
