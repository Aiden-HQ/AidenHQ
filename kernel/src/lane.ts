// The fast chat lane's exchanges (the chat-lane module, role kernel.lane). Each lane agent has one chat task (setup makes it:
// grants `chat_task`), unassigned and in backlog, so neither Paperclip nor the wake inbox runs anything on it: tasks are the
// only conversation store, and the lane answers there. POST /v1/channel/exchange writes one lane turn onto it: the owner's
// words the lane received (from the agent's own bot) posted as the owner, the lane's reply posted as the agent (the job
// outcome post, outcomes.ts, kind `lane`). Both carry the kernel's self tag `<!-- aidenhq:job=lane-<turn> kind=owner|lane -->`
// (wakes.ts SELF_TAG: no wake), and each is posted at most once per turn. The kernel resolves the task and the author itself:
// the lane names only the agent, never a task, so it can speak as the owner only in a lane agent's own chat. Both texts are
// neutralised, so neither can forge a marker.
// An app's asks and actions (app-access.ts) are threads on its app task, one per viewer: the kernel posts the viewer's words
// there as the owning agent with a `kind=viewer` tag (never as the owner), and the lane's reply carries the thread's viewer in
// its turn (`a<viewer>-…`), so every line of a thread is tagged with it and no viewer's turns reach another's.
import { neutral, type Api } from "./channels.ts";
import { maskSecretsCut } from "./mask-secrets.ts";
import { sanitizeToolText } from "../sdk/src/model-text.ts";
import type { Once } from "./once.ts";
import type { Latency } from "./latency.ts";
import type { Facts } from "./facts.ts";
import { factWriter, iso } from "./factlog.ts";
import { httpError as fail } from "./http.ts";
import type { Asked } from "../../modules/apps-platform/src/app-access.ts";

/** Posts a comment as an agent once per `job` (outcomes.ts `post`, kind `lane` or `viewer`): never the owner's words, and it wakes nobody. */
type PostAsAgent = (agent: string, task: string, job: string, body: string, kind?: "lane" | "viewer") => Promise<{ id: string }>;
/** The grants table as the lane reads it: each agent's chat task, and each app's owning agent (its Paperclip id) and app task. */
type LaneGrants = { agents?: Record<string, Record<string, unknown>>; apps?: Record<string, { owner?: unknown; task?: unknown } | undefined> };
/** The app intake's side the lane answers (app-access.ts): open viewer threads, and closing a thread's asks with its reply. */
type Intake = { threads(): { app: string; viewer: string; open: string[] }[]; answer(app: string, viewer: string, requests: string[], reply: string): unknown };

/** An app's owning agent and app task from the grants table, when that agent has a fast lane to answer in it. */
function appTaskOf(g: LaneGrants, app: string): { owner: string; task: string } | undefined {
  const a = g.apps && Object.hasOwn(g.apps, app) ? g.apps[app] : undefined;
  const owner = typeof a?.owner === "string" ? a.owner : "", task = typeof a?.task === "string" ? a.task : "";
  return owner && task && typeof g.agents?.[owner]?.chat_task === "string" ? { owner, task } : undefined;
}

const TURN = /^[A-Za-z0-9_-]{1,59}$/;
/** A turn on an app thread names its viewer first: `a<viewer>-…`. */
const THREAD_TURN = /^a([0-9a-f]{10})-[A-Za-z0-9_-]{1,40}$/;
const ownerTag = (job: string) => `<!-- aidenhq:job=${job} kind=owner -->`;
/** The owner's words on their way in: secrets masked (before the limit, never after), then neutralised (the order summon.ts uses), so neither a key nor a marker is stored. */
const ownerText = (text: string, max = Infinity) => neutral(maskSecretsCut(text, max));
/** A lane reply's text as it is posted: neutralised, then stripped of the tool-call markup a model can write instead of calling a tool. */
const replyText = (text: string) => neutral(sanitizeToolText(text)).trim();
/** The line a lane posts when its model text was only tool markup: it never claims work the lane did not file. */
const NO_ANSWER = "I couldn't get to an answer on that one. Could you rephrase, or shall I look into it properly?";

export function createLane({ latency, once, owner, postAsAgent, grantsFile, intake = () => undefined, facts, log = () => {} }: {
  /** The fact log: the owner's words are a task.commented fact (actor `account:<via>`). */
  facts?: Facts;
  /** First-reply timing (latency.ts). */
  latency?: Latency;
  /** The one durable once-only write (once.ts). */
  once: Once;
  /** The control plane as the owner. */
  owner: Api;
  postAsAgent: PostAsAgent;
  grantsFile: () => LaneGrants;
  /** The app intake (the accounts' app access, built after the lane). */
  intake?: () => Intake | undefined;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  // The owner's side, once (once.ts): a retry after an unknown outcome looks for the turn's tag first. (The agent's side is the
  // outcome post's own once.)
  const ownerOnce = async (task: string, job: string, text: string): Promise<string> => (await once(ownerTag(job), async (retry) => {
    const unknown = (e: Error) => fail(502, "unknown", `posting the owner's words: ${e.message}`);
    if (retry) {
      const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}/comments?order=desc&limit=100`).catch((e) => { throw unknown(e); });
      const found = (Array.isArray(r.json) ? r.json : []).find((c: { body?: unknown }) => typeof c.body === "string" && c.body.includes(ownerTag(job)));
      if (found) return String(found.id);
    }
    const r = await owner("POST", `/api/issues/${encodeURIComponent(task)}/comments`, { body: `${text}\n\n${ownerTag(job)}` }).catch((e) => { throw unknown(e); });
    if (r.status >= 500) throw fail(502, "unknown", `posting the owner's words: ${r.status}`);
    if (r.status >= 300) throw fail(502, "upstream", `posting the owner's words: ${r.status}`);
    return String(r.json?.id);
  })).value;

  return {
    /** Whether an app's asks have someone to answer them: an owning agent with a fast lane, and its app task. */
    askable: (app: string) => Boolean(appTaskOf(grantsFile(), app)),

    /** A viewer's ask or action onto the app task, as that viewer's thread line (posted once per request). */
    async ask(a: Asked): Promise<void> {
      const t = appTaskOf(grantsFile(), a.app);
      if (!t) throw fail(409, "conflict", `${a.app} has no agent with a fast lane to answer it`);
      // The first line is the kernel's: who, where, and whether they asked or pressed a declared action (checked against the
      // registry), so text a viewer types can never pass for a press. The rest is theirs (bounded at intake), neutralised.
      const head = `${a.email} (${a.role}) in ${a.app}, ${a.action ? `pressed the action ${a.action.name}` : "asking"}`;
      const said = a.action ? `${a.action.does}\nInputs: ${JSON.stringify(a.action.inputs)}` : a.text;
      await postAsAgent(t.owner, t.task, `lane-v${a.viewer}-${a.id.replace(/^req_/, "")}`, neutral(`${head}\n${said}`), "viewer");
    },

    /** Every viewer thread with an open ask, for the lane's scan: the owning agent, the app, its app task and the viewer. */
    threads(): { agent: string; app: string; task: string; viewer: string; open: string[] }[] {
      const g = grantsFile();
      return (intake()?.threads() ?? []).flatMap((t) => {
        const at = appTaskOf(g, t.app);
        return at ? [{ agent: at.owner, app: t.app, task: at.task, viewer: t.viewer, open: t.open }] : [];
      });
    },

    /** One lane turn onto the agent's chat task: the owner's words first (when the lane received them), then its reply. */
    async exchange(module: string, b: { agent?: unknown; turn?: unknown; owner_text?: unknown; reply?: unknown; via?: unknown; answers?: unknown; first_for?: unknown; app?: unknown; requests?: unknown }) {
      const agent = typeof b.agent === "string" ? b.agent : "";
      const turn = typeof b.turn === "string" && TURN.test(b.turn) ? b.turn : "";
      const said = typeof b.owner_text === "string" ? ownerText(b.owner_text, 8000).trim() : "";
      const reply = typeof b.reply === "string" ? replyText(b.reply.slice(0, 30_000)) : "";
      // A reply whose whole body was tool markup is posted as a plain line: an empty lane body is refused, and silence would
      // leave the owner waiting on work the lane never filed.
      const posted = reply || (typeof b.reply === "string" && b.reply.trim() ? NO_ANSWER : "");
      // The owner's comment this reply answers, carried in the reply's tag (job `lane-<turn>_<comment>`, which only the kernel writes):
      // the board's `ask` counts only a reply that answers its own message. The tag's job part is at most 64 characters.
      const answers = typeof b.answers === "string" && /^[A-Za-z0-9-]{1,40}$/.test(b.answers) ? b.answers : "";
      // An acknowledgement's `first_for`: the same comment id, for the first-reply timing only (no tag, so it never counts as the answer).
      const firstFor = typeof b.first_for === "string" && /^[A-Za-z0-9-]{1,40}$/.test(b.first_for) ? b.first_for : "";
      const via = typeof b.via === "string" && /^[a-z]{1,20}$/.test(b.via) ? b.via : "chat";
      if (!agent || !turn || (!said && !posted)) throw fail(400, "bad_request", "send {agent, turn ([A-Za-z0-9_-]), owner_text?, reply?, via?, answers?} with at least one text");
      // An app thread: the app's own task, only for its owning agent, a reply only, under a turn that names the thread's viewer.
      const app = typeof b.app === "string" ? b.app : "";
      const thread = app ? THREAD_TURN.exec(turn) : null;
      if (app && (!thread || said)) throw fail(400, "bad_request", "an app thread takes a reply only, under a turn a<viewer>-…");
      const at = app ? appTaskOf(grantsFile(), app) : undefined;
      if (app && at?.owner !== agent) throw fail(404, "not_found", `${agent} doesn't answer in ${app}`);
      const task = at ? at.task : grantsFile().agents?.[agent]?.chat_task;
      if (typeof task !== "string" || !task) throw fail(404, "not_found", `${agent} has no chat task (no chat: block)`);
      const job = `lane-${turn}`;
      if (answers && `${job}_${answers}`.length > 64) throw fail(400, "bad_request", "answers is too long for this turn");
      const out: { task: string; owner?: string; agent?: string; answered?: number } = { task };
      if (said) {
        out.owner = await ownerOnce(task, job, `[${via}] ${said}`);
        latency?.said(out.owner, "lane", task);
        factWriter(facts, log)({ type: "task.commented", subject: `task:${task}`, version: out.owner, at: iso(Date.now()), actor: `account:${via}`, task, data: { kind: "comment" } });
      }
      if (posted)
        out.agent = (await postAsAgent(agent, task, answers ? `${job}_${answers}` : job, posted).catch((e: Error & { status?: number; code?: string }) => {
          throw e.name === "OutcomeError" ? fail(e.status!, e.code!, e.message) : e;
        })).id;
      // The thread's asks this reply answers: the ones the turn read.
      const requests = Array.isArray(b.requests) ? b.requests.filter((r): r is string => typeof r === "string").slice(0, 50) : [];
      if (thread && posted && requests.length) {
        const i = intake();
        if (!i) throw fail(503, "unavailable", "the app intake isn't open yet");
        out.answered = (i.answer(app, thread[1]!, requests, posted) as { answered?: number } | undefined)?.answered;
      }
      const timed = answers || firstFor;
      if (!app && posted && timed && latency) {
        // The reply's own time; a board chat message (posted by the board, not through `said`) is read back off the response path.
        const repliedAt = Date.now();
        void (async () => {
          if (!latency.has(timed)) {
            // ignore: an unreadable comment list skips the latency sample
            const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}/comments?order=desc&limit=100`).catch(() => undefined);
            const c = (Array.isArray(r?.json) ? r.json : []).find((x: { id?: unknown }) => x.id === timed) as { createdAt?: string } | undefined;
            const at = Date.parse(c?.createdAt ?? "");
            if (Number.isFinite(at)) latency.said(timed, "lane", task, at);
          }
          latency.replied(timed, repliedAt);
        })();
      }
      log("lane exchange", { module, agent, turn, owner: Boolean(said), reply: Boolean(reply) });
      return out;
    },
  };
}
export type Lane = ReturnType<typeof createLane>;
