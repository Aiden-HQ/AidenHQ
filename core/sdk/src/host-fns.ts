import { z } from "zod";
import { Envelope } from "./source.ts";

// The host functions modules call through `ctx.host(fn, args)`: each one's arguments, which the kernel registers as they are here
// (so they are defined once), and its result, which the SDK parses once before module code sees it. A result left `z.unknown()`
// depends on its arguments or is the vendor's or the app's own answer. A listed result is contract: change it only additively.
// Kernel-internal host functions, and those the SDK's own `HostApi` methods call, stay out.

// A check input's staged key starts with this (the kernel's own `CHECK_INPUT_PREFIX`); `files.stage` refuses it.
const CHECK_INPUT_PREFIX = "check-input:";

function fn<A extends z.ZodType>(args: A): { args: A; result: z.ZodUnknown };
function fn<A extends z.ZodType, R extends z.ZodType>(args: A, result: R): { args: A; result: R };
function fn(args: z.ZodType, result: z.ZodType = z.unknown()) {
  return { args, result };
}
const none = z.strictObject({});
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const FullSha = z.string().regex(/^[0-9a-f]{40}$/, "a full commit sha");
const Repo = z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/, "owner/name");
const SandboxId = z.string().regex(/^[a-z0-9_-]{1,64}$/);
const LocalRepo = z.string().regex(/^local\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/, "local/<name>");
const Dry = z.boolean().optional();
const Cause = z.string().regex(/^[A-Za-z0-9_.:/@-]{1,160}$/);
const Episode = z.string().regex(/^[A-Za-z0-9_.:/@+-]{1,100}$/);
const Facts = z.record(z.string().max(100), z.string().max(500)).refine((f) => Object.keys(f).length <= 20, "at most 20 facts");
const Found = z.strictObject({ tools: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)).min(1).max(10), contains: z.string().regex(/^[\w:.-]{1,200}$/) });
const Strs = z.array(z.string().min(1).max(500)).min(1).max(100);
const ModuleName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const Pointer = z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/);
// Apps: an app's name, or one of its pull request previews to look at.
const App = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const Seen = z.union([App, z.string().max(40).regex(/^[a-z][a-z0-9-]*-pr-[1-9][0-9]*$/)]);
const AppSha = z.string().regex(/^[0-9a-f]{7,40}$/);
const Gen = z.number().int().positive();
const Email = z.string().max(200).transform((e) => e.trim().toLowerCase()).pipe(z.string().regex(/^[^@\s]+@[^@\s]+$/));
const Pr = z.strictObject({ app: App, pr: z.number().int().positive() });
const RENDER_SCRIPT_MAX = 256 * 1024;
const EXPORT_MAX = { rows: 20_000, bytes: 32 * 1024 * 1024 };

// Text a person reads before they tap: nothing in it may hide or reorder what it says. The joiners and the emoji style marks stay:
// some scripts and emoji are written with them.
const PlainText = (max: number) => z.string().trim().min(1).max(max).regex(/^(?:[^\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\uFFF9-\uFFFB\p{Default_Ignorable_Code_Point}]|[\u200C\u200D\uFE0E\uFE0F])*$/u, "plain text: no control, direction or hidden characters");
const QuestionState = z.enum(["open", "answered", "expired", "withdrawn"]);

export const HostFns = {
  // Settings, incidents, waits and the owner's words.
  "settings.read": fn(z.strictObject({ keys: z.array(z.string().min(1)).max(100) })),
  // `base`: the revision the tool computed its value from, so a change made since is refused rather than overwritten.
  // The repositories the loaded modules' settings list for a feed (`feed_repos`), for the settings that name the caller in `read_by`.
  "settings.feed_repos": fn(none, z.array(z.string())),
  "settings.save": fn(z.strictObject({ changes: z.array(z.strictObject({ key: z.string().min(1), value: z.unknown(), base: z.number().int().min(0).optional() })).min(1).max(50) })),
  "incident.raise": fn(
    z.strictObject({
      cause: Cause,
      episode: Episode,
      title: z.string().trim().min(1).max(200),
      body: z.string().trim().min(1).max(4_000),
      /** The responsible agent's key; absent or off, the fleet's settler, then the chief of staff, then the owner. */
      to: z.string().min(1).max(100).optional(),
      /** `critical` also tells the owner once per episode. */
      severity: z.enum(["warning", "critical"]).optional(),
      facts: Facts.optional(),
    }),
  ),
  "incident.resolve": fn(z.strictObject({ cause: Cause, episode: Episode, evidence: z.string().trim().min(1).max(500) }), z.looseObject({ state: z.enum(["closed", "stale", "none", "blocked"]) })),
  "incident.open": fn(none, z.looseObject({ open: z.array(z.looseObject({ cause: z.string(), episode: z.string(), since: z.string(), facts: z.record(z.string(), z.string()) })) })),
  "module.health": fn(
    z.union([
      z.strictObject({
        state: z.literal("degraded"),
        detail: z.string().min(1).max(300).optional(),
        owner_action: z.strictObject({ connection: z.string().min(1).max(100), action: z.enum(["reconnect", "reinstall"]) }).optional(),
      }),
      z.strictObject({ state: z.literal("ok"), evidence: z.string().trim().min(1).max(300).optional() }),
    ]),
    z.null(),
  ),
  // `resume`: the wake goes on with the arming run's own work, under the authority that run had (only a module with `tools.owner_granted`).
  "waits.arm": fn(z.strictObject({ key: z.string().min(1).max(200), label: z.string().min(1).max(200), resume: z.literal(true).optional() }), z.looseObject({ armed: z.boolean() })),
  "waits.end": fn(z.strictObject({ key: z.string().min(1).max(200), outcome: z.string().min(1).max(500) }), z.looseObject({ ended: z.number() })),
  // A question to the owner for the calling run's task, whose reply wakes it, with a link to one of the module's own pages.
  // `owner.settle` ends that question with what came of it, once; false when it is no longer open. All three only for a module with `tools.owner_granted`.
  "owner.ask": fn(
    z.strictObject({ key: z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/), question: z.string().trim().min(1).max(2_000), page: z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/), label: z.string().min(1).max(60) }) }),
    z.union([z.looseObject({ asked: z.literal(true) }), z.looseObject({ asked: z.literal(false), why: z.string() })]),
  ),
  "owner.settle": fn(z.strictObject({ key: z.string().min(1).max(120), task: z.uuid(), label: z.string().min(1).max(200), outcome: z.string().min(1).max(500) }), z.looseObject({ settled: z.boolean() })),
  // Whether that question is still what its task waits on.
  "owner.waiting": fn(z.strictObject({ key: z.string().min(1).max(120), task: z.uuid() }), z.looseObject({ waiting: z.boolean() })),
  // The kernel process that is running: another id means it started again since.
  "kernel.boot": fn(none, z.looseObject({ id: z.string() })),
  "owner.words": fn(z.strictObject({ comment: z.uuid() })),
  "agent.key": fn(none, z.looseObject({ key: z.string(), name: z.string() })),
  "task.conversation": fn(none, z.looseObject({ channel: z.string().nullable(), thread: z.string().nullable(), conversations: z.array(z.string()), claimed: z.array(z.string()) })),
  "secret.fingerprint": fn(z.strictObject({ name: z.string(), key: z.string() }), z.looseObject({ fingerprint: z.string().nullable() })),
  "tools.call": fn(z.strictObject({ connection: z.string(), tool: z.string(), args: z.unknown() })),
  "services.call": fn(
    z.strictObject({
      service: z.string(),
      method: z.string().regex(/^[A-Z]+$/).optional(),
      // A path on the service, never a URL: it starts with one / and stays on the service's own address.
      path: z.string().regex(/^\/(?!\/)[^\s\\]*$/, "a path on the service, like /asr?output=json"),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
      body_base64: z.string().optional(),
      body_secret: z.strictObject({ secret: z.string(), field: z.string() }).optional(),
    }),
  ),
  // A short text read aloud, for module code outside an agent's run (a module with the power `speech`): the voice and engine of the Board's Listen, counted and limited
  // as it, only at hosts that keep nothing. `audio_base64` is a whole WAV file: 16-bit mono PCM, at the rate its header names, which depends on the voice. It answers within
  // `timeout_ms`, or says why not: `unavailable` (no key, no host that keeps nothing, or Speech is on this server, which has
  // no voice), `limit` (the install's spend limit), `busy` (the module's earlier ones are still going), `timeout` or `failed`.
  "speech.say": fn(
    z.strictObject({ text: z.string().trim().min(1).max(600), timeout_ms: z.number().int().min(1_000).max(30_000).default(15_000) }),
    z.union([z.looseObject({ audio_base64: z.string(), mime: z.literal("audio/wav") }), z.looseObject({ refused: z.enum(["unavailable", "limit", "busy", "timeout", "failed"]), why: z.string() })]),
  ),
  "connection.need": fn(
    z.strictObject({ key: z.string().regex(/^[A-Za-z0-9_.:\/-]{1,120}$/).optional(), label: z.string().min(1).max(80).optional(), value: z.string().min(1).max(300).optional(), hint: z.url({ protocol: /^https$/ }).max(500).optional(), clear: z.literal(true).optional() }),
  ),
  "app.identity": fn(none),

  // Sources.
  "sources.push": fn(Envelope),
  "sources.read": fn(z.strictObject({ name: z.string().min(1), params: z.array(z.unknown()).default([]) })),
  // Whether a thread of the source's own connection holds an ask still waiting for its reply: a chat source keeps such a thread's replies in the log whoever wrote them.
  "sources.open_ask_thread": fn(z.strictObject({ ns: z.string(), resource: z.string().min(1), thread: z.string().min(1) }), z.looseObject({ open: z.boolean() })),
  "sources.accounts": fn(none, z.looseObject({ accounts: z.array(z.string()) })),
  "sources.gap": fn(z.strictObject({ scopes: z.array(z.string().min(1)).max(1000).optional(), from: z.iso.datetime({ offset: true }).optional() }), z.looseObject({ owed: z.literal(true) })),
  "sources.wake": fn(none, z.looseObject({ woken: z.literal(true) })),
  "files.stage": fn(
    z.strictObject({
      key: z.string().regex(/^[\w:.-]{1,200}$/).refine((k) => !k.startsWith(CHECK_INPUT_PREFIX), `keys starting ${CHECK_INPUT_PREFIX} are a check input's`),
      // A file name as one plain line: no control characters, no path marks.
      name: z.string().regex(/^[^\x00-\x1f\x7f/\\]{1,200}$/),
      mime: z.string().regex(/^[\w.+-]{1,100}\/[\w.+-]{1,100}$/),
      data_base64: z.string().min(1),
    }),
  ),
  "account.identify": fn(
    z
      .strictObject({
        identity: z.string().min(1).max(200).optional(),
        hosts: z.record(z.string().regex(HOST), z.string().regex(/^[A-Za-z0-9]{1,64}$/)).refine((h) => Object.keys(h).length <= 20, "at most 20 hosts").optional(),
      })
      .refine((a) => a.identity !== undefined || a.hosts !== undefined, "name an identity or hosts"),
  ),
  "pairing.redeem": fn(z.strictObject({ connection: z.string().min(1), code: z.string().min(1).max(100), identity: z.string().min(1).max(200) })),
  "pairing.owner": fn(z.strictObject({ connection: z.string().min(1) })),
  "notices.answered": fn(
    z.strictObject({ connection: z.string().min(1), exact: z.literal(true).optional(), match: z.record(Pointer, z.string().min(1).max(200)).refine((m) => Object.keys(m).length > 0 && Object.keys(m).length <= 4, "one to four pointers") }),
  ),

  // Lookups: points, the team directory, writes and tasks.
  "points.read": fn(z.object({ point: z.string() })),
  "agents.directory": fn(z.object({ connections: z.array(z.string().min(1)).max(50).default([]) }), z.array(z.looseObject({ key: z.string(), name: z.string(), description: z.string(), enabled: z.boolean(), reads: z.array(z.string()) }))),
  "writes.found": fn(Found, z.looseObject({ task: z.string(), agent: z.string(), open: z.boolean() }).nullable()),
  "writes.pending": fn(Found, z.boolean()),
  "writes.unknown": fn(Found, z.boolean()),
  "writes.echo": fn(z.strictObject({ target: z.string().regex(/^[\w:.-]{1,200}$/), text: z.string().min(1).max(262_144) }), z.looseObject({ echo: z.enum(["own", "pending", "none"]), task: z.string().optional() })),
  "tasks.find": fn(
    z
      .strictObject({ keys: Strs.optional(), markers: Strs.optional(), task: z.uuid().optional(), number: z.number().int().positive().optional(), label: z.string().min(1).max(60).optional(), counterparty: z.string().min(1).max(500).optional(), owner_open: z.literal(true).optional(), after: z.string().regex(/^\d+$/).optional() })
      .refine((a) => [a.keys, a.markers, a.task, a.number, a.label, a.counterparty, a.owner_open].filter((x) => x !== undefined).length === 1, "name one of keys, markers, task, number, label, counterparty or owner_open"),
    z.looseObject({
      tasks: z.array(
        z.looseObject({
          task: z.string(),
          number: z.number(),
          title: z.string(),
          status: z.string(),
          assignee: z.string().nullable(),
          labels: z.array(z.string()),
          filings: z.array(z.looseObject({ key: z.string(), filer: z.string(), role: z.enum(["owner", "evidence"]), evidence: z.record(z.string(), z.unknown()).nullable().optional() })),
          created_at: z.string(),
        }),
      ),
      // The page's last task number: pass it as `after` for the next page.
      next: z.string().optional(),
    }),
  ),

  // The newest answer of a task the calling module filed (`create_task`): `key` the module's own filing key, `state` how its newest
  // run stands (`working` before one ends, `failed` when it did not finish), `text` the run's last message, once committed. Null for any other
  // task. A run's end reaches a subscription naming `core` and its kind (`attempt.done`, `attempt.failed`, `attempt.refused`), with the task's id:
  // read it then. A run's record goes 62 days after it ends, and its answer here with it.
  "tasks.answer": fn(z.strictObject({ task: z.uuid() }), z.looseObject({ key: z.string().nullable(), state: z.enum(["working", "answered", "failed"]), text: z.string().nullable() }).nullable()),

  // A short question to the owner with one to three buttons and a deadline (a module with the power `owner_questions`), shown in their
  // chat with the lead agent and sent like any urgent notice, to the first of the owner's channels that works. It starts no agent run and approves nothing: the module hears which button
  // was tapped as its own `question.outcome` event (`{ key, outcome: "answered", option }` or `{ key, outcome: "expired" }`, once) and does the rest.
  // `text` is the module's own words, `quote` anyone's: both are shown as plain text, the quote marked as one. The same call again
  // under one `key` asks nothing new and says how the question stands; another question under it is refused.
  "owner.question": fn(
    z.strictObject({
      key: z.string().min(1).max(200),
      text: PlainText(500),
      quote: PlainText(2_000).optional(),
      options: z.array(z.string().regex(/^[\x21-\x7E](?:[\x20-\x7E]{0,28}[\x21-\x7E])?$/, "a button is 1 to 30 plain characters")).min(1).max(3).refine((o) => new Set(o).size === o.length, "each button says something else"),
      seconds: z.number().int().min(10).max(86_400),
    }),
    z.looseObject({ state: QuestionState }),
  ),
  // The module takes its question back: its buttons stop counting and it says so wherever it was shown. Answers how it stands, so
  // a tap that came first is `answered` (its event is on the way); null when there is no such question. Taking it back sends no event.
  "owner.withdraw": fn(z.strictObject({ key: z.string().min(1).max(200) }), z.looseObject({ state: QuestionState }).nullable()),

  // One short model answer with no tools, outside any agent's run (a module with the power `answers`): `instructions` are the module's,
  // `text` is anyone's words, which the model reads as data; `memory` lends it what the agent of that key remembers, the facts closest to `text`
  // first, which the module never sees itself; `schema` is the JSON Schema the answer is held to. The kernel picks the model,
  // counts the spend and calls only hosts that keep nothing. The model is not asked, or is cut off, once `timeout_ms` has passed; a wait for the kernel's database can add to that. It answers, or says why not: `unavailable`
  // (no host promises to keep nothing), `limit` (the install's spend limit), `timeout`, `malformed` (not in the schema) or `failed`.
  "model.answer": fn(
    z.strictObject({
      instructions: z.string().trim().min(1).max(8_000),
      text: z.string().trim().min(1).max(24_000),
      memory: z.string().min(1).max(100).optional(),
      schema: z.record(z.string(), z.unknown()),
      timeout_ms: z.number().int().min(1_000).max(60_000).default(20_000),
    }),
    z.union([z.looseObject({ answer: z.unknown() }), z.looseObject({ refused: z.enum(["unavailable", "limit", "timeout", "malformed", "failed"]), why: z.string() })]),
  ),

  // The library (a `hub` module).
  "share.export": fn(z.strictObject({ module: ModuleName, sha: Sha.optional() })),
  "advisories.read": fn(none),
  "marketplace.ancestor": fn(z.strictObject({ marketplace: ModuleName, commit: Sha, of: Sha })),

  // Checks.
  "checks.run": fn(z.strictObject({ check: z.string().min(1).max(100), repo: Repo, sha: FullSha, spec: z.record(z.string(), z.string()).optional(), key: z.string().min(1).max(200).optional() })),
  "checks.heads": fn(z.strictObject({ repos: z.array(z.strictObject({ repo: Repo, branch: z.string().min(1).max(200).optional() })).max(200) })),
  "checks.app_repos": fn(none),
  "checks.input": fn(z.strictObject({ content: z.string().min(1) })),
  "checks.result": fn(z.strictObject({ id: SandboxId })),
  "checks.stop": fn(z.strictObject({ id: SandboxId })),
  "checks.kept": fn(z.strictObject({ id: SandboxId })),
  "checks.verify": fn(
    z.strictObject({
      receipt: z.unknown(),
      binding: z.strictObject({ repo: Repo, head: FullSha, run: z.string().min(1).max(100), hash: z.string().min(1), result: z.string().regex(/^[0-9a-f]{64}$/).exactOptional(), none: z.boolean().exactOptional() }),
      // The check the caller started: a receipt of any other check is refused.
      id: SandboxId.optional(),
    }),
  ),

  // The code host.
  "codehost.local_create": fn(z.strictObject({ repo: LocalRepo, dry: Dry })),
  "codehost.local_open": fn(z.strictObject({ repo: LocalRepo, branch: z.string().min(1).max(200), title: z.string().max(300).optional(), body: z.string().max(20_000).optional(), dry: Dry })),
  "codehost.local_read": fn(z.strictObject({ repo: LocalRepo, number: z.number().int().positive() })),
  "codehost.local_close": fn(z.strictObject({ repo: LocalRepo, number: z.number().int().positive(), dry: Dry })),
  "codehost.local_merge": fn(z.strictObject({ repo: LocalRepo, number: z.number().int().positive(), head: FullSha, check: z.string().min(1).max(100), id: SandboxId, dry: Dry })),
  "codehost.publish_check": fn(z.strictObject({ repo: z.string().min(3).max(201), branch: z.string().min(1).max(255).optional() })),
  "codehost.filed_on": fn(z.strictObject({ repo: z.string().min(3).max(201), number: z.number().int(), branch: z.string().min(1).max(255) })),
  "codehost.create_check": fn(z.strictObject({ repo: z.string().min(3).max(201) })),
  "codehost.review_gate": fn(
    z.strictObject({ repo: z.string().min(3).max(201), number: z.number().int().positive(), head: z.string().regex(/^[0-9a-f]{40}$/) }),
    // `none`: no module gives a verdict (code review off), which the merge rule reads as no verdict.
    z.union([z.looseObject({ none: z.literal(true) }), z.looseObject({ verdict: z.enum(["pass", "wait"]), reasons: z.array(z.looseObject({ code: z.string(), text: z.string() })), open_important: z.number().optional(), tier: z.string().optional(), reviewed_head: z.string().optional() })]),
  ),
  "codehost.deploy_branches": fn(none, z.array(z.looseObject({ repo: z.string(), branch: z.string() }))),
  "codehost.repair_merge": fn(
    z.strictObject({
      repo: z.string().min(3).max(201),
      head: Sha,
      base: Sha,
      base_ref: z.string().min(1).max(255),
      entries: z.array(z.strictObject({ path: z.string().min(1).max(4096), mode: z.string().regex(/^[0-7]{6}$/), sha: Sha.nullable(), content: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).optional() })).max(100_000),
      globs: z.array(z.string().min(1).max(300)).max(200),
      ci_regenerates: z.boolean(),
    }),
  ),
  "codehost.app_create": fn(z.strictObject({ code: z.string().regex(/^[\w-]{1,200}$/) })),
  "codehost.app_adopt": fn(none),
  "codehost.app_exists": fn(none),
  "codehost.app_remove": fn(none),
  "codehost.app_test": fn(none),
  "sandbox.mark_untrusted": fn(z.strictObject({ task: z.uuid(), why: z.string().min(1).max(500) })),

  // Apps.
  "apps.actionable": fn(z.strictObject({ name: App })),
  "apps.list": fn(none),
  "apps.status": fn(z.strictObject({ name: App, stats: z.boolean().optional() })),
  "apps.health": fn(none),
  "apps.logs": fn(z.strictObject({ name: App, tail: z.number().int().min(1).max(1000).optional(), service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/).optional() })),
  "apps.commit": fn(z.strictObject({ name: App, sha: AppSha.optional() })),
  "apps.change": fn(z.strictObject({ name: App, sha: AppSha.optional(), from: z.string().regex(/^[0-9a-f]{40}$/).optional() })),
  "apps.no_auto_rollback": fn(z.strictObject({ name: App, sha: z.string().regex(/^[0-9a-f]{40}$/) })),
  "apps.auto_deploying": fn(none),
  "apps.file": fn(z.strictObject({ tool: z.enum(["app_deploy", "app_rollback", "app_incident"]), args: z.record(z.string(), z.unknown()), key: z.string().min(1).max(200) })),
  "apps.deploy_when_built": fn(z.strictObject({ name: App, sha: z.string().regex(/^[0-9a-f]{40}$/), req: z.string().regex(/^[0-9a-f-]{36}$/), attempt: z.number().int().positive(), grace_sec: z.number().int().positive().optional() })),
  "apps.image_keep": fn(z.strictObject({ name: App, keep: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/)).max(32) })),
  "apps.settle": fn(z.strictObject({ name: App, gen: Gen, until: z.number().int().positive() })),
  "apps.identity": fn(z.strictObject({ name: Seen })),
  "apps.facts": fn(z.strictObject({ name: Seen })),
  "apps.render": fn(
    z.strictObject({
      script: z.string().min(1).max(RENDER_SCRIPT_MAX),
      input: z.record(z.string(), z.unknown()),
      timeout_s: z.number().int().min(5).max(120),
      wait_until: z.number().int().positive().optional(),
      target: z.union([z.strictObject({ app: Seen, tried: z.boolean().optional(), path: z.string().max(2000), gen: z.number().int().positive().optional() }), z.strictObject({ url: z.string() })]),
    }),
  ),
  "apps.canary": fn(z.strictObject({ app: App, text: z.string().min(1).max(4000), path: z.string().max(2000).optional(), width: z.number().int().min(320).max(1920).optional() })),
  "apps.who": fn(none),
  "apps.query": fn(z.strictObject({ tried: z.boolean().optional(), name: App, path: z.string().max(2000) })),
  "apps.agent_probe": fn(z.strictObject({ name: App, gen: z.number().int().positive().optional() })),
  // `tried`: the module's deploy history holds a deploy of the app (what its first-deploy answer must tell apart).
  "apps.api": fn(z.strictObject({ tried: z.boolean().optional(), name: App, method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), path: z.string().max(2000), body: z.unknown().optional(), role: z.enum(["admin", "member"]).optional() })),
  "apps.exec": fn(z.strictObject({ name: App, script: z.string(), gen: z.number().int().positive() })),
  "apps.exec_result": fn(z.strictObject({ name: App, handle: z.string().regex(/^run_[0-9a-f]{16}$/) })),
  "apps.roles": fn(z.strictObject({ name: App })),
  "apps.sharing": fn(z.strictObject({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/) })),
  "apps.role_set": fn(z.strictObject({ name: App, requester: Email, email: Email, role: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).nullable(), request: z.string().max(40).optional() })),
  "warehouse.read": fn(z.strictObject({ sql: z.string().min(1).max(100_000), params: z.array(z.unknown()).max(20).default([]), search_path: z.array(z.string()).max(4).optional() })),
  "apps.workspace_export": fn(z.strictObject({ sql: z.string().min(1).max(100_000), params: z.array(z.unknown()).max(20).default([]), rows: z.number().int().min(1).max(EXPORT_MAX.rows), bytes: z.number().int().min(1).max(EXPORT_MAX.bytes) })),
  "apps.previewable": fn(none),
  "apps.preview_put": fn(Pr.extend({ sha: z.string().regex(/^[0-9a-f]{40}$/) })),
  "apps.preview_remove": fn(Pr),
  "apps.previews": fn(none),
} as const;
export type HostFns = typeof HostFns;
