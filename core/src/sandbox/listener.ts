import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptRef, SandboxId } from "../kinds/index.ts";
import { BOX_BODY_MAX, Hint, KERNEL_ANSWER, LAUNCHER_HEADER, SANDBOX_ENDED, sessionRowError, SessionRow } from "../../launcher/protocol.ts";
import type { Identity } from "../identity/index.ts";
import type { Store } from "../store/index.ts";
import { AppGap, repoParts, repoScope, scopeRefusal, type AppGapKind, type CodeHost } from "./codehost.ts";
import { forwardModel, modelList, type BoxProvider, type GatewayDeps, type ModelRoute, type Pause } from "./gateway.ts";
import { authorize } from "../policy/index.ts";
import { CheckSpec } from "./check.ts";
import { SHA, stagedRef, type GitCache } from "./git.ts";
import { branchName } from "./session.ts";
import { verifySandboxToken, type CallerRefusal, type SandboxCaller } from "./token.ts";
import { serveMcp, type ReadTools, type RenderResult } from "./tools.ts";
import { serveAgentMcp, type AgentCalls } from "./agent-mcp.ts";
import { inputWakes, serveAck, serveInput, type AgentInbox } from "./agent-input.ts";
import { log } from "../kinds/index.ts";

// The kernel's side of the box route, mounted under `/sandbox/` on the one kernel listener. Every request must come
// through the launcher (its key in `x-aidenhq-launcher`, else 403); every box route then verifies the box's sandbox
// token against the row in its own transaction (else 401, with no detail). [R:core.box-token]

type SandboxRoute = {
  method: "GET" | "HEAD" | "POST";
  pattern: string;
  handler(req: Request, params: Record<string, string>): Promise<Response>;
  maxBody?: number;
  stream?: boolean;
};
type SandboxDeps = {
  launcherKey(): string | undefined;
  read: Identity["readSandboxToken"];
  codeHost: CodeHost;
  git: GitCache;
  // The repos legacy scope lets a session reach (the agents orgs, the product repo, the repos listed for the Maintainer
  // or Ship, and `local/*`; never the instance repo). Default deny.
  listed(repo: string): boolean;
  // The repos a run's computer may also read (the instance repo too); absent, the same as `listed`.
  clone?(repo: string): boolean;
  // The instance repository: the one repository an upload stages for `code.apply`, which no publish reaches.
  instanceRepo?(): string | undefined;
  // A box's token ask the GitHub App could not serve (`null`: it served one): the owner is told on the GitHub connection.
  appNeed?(repo: string, gap: AppGapKind | null): Promise<void>;
  // A box's token ask refused because the repository is not on the agents' list (`false`: one for it worked): a line on the
  // GitHub connection naming the list. The box's own refusal is unchanged.
  scopeNeed?(repo: string, needed: boolean): Promise<void>;
  // Why this run gets no GitHub read token (legacy's caller checks), or undefined.
  tokenRefusal(c: SandboxCaller): Promise<string | undefined>;
  tools: ReadTools;
  render: RenderResult;
  // An agent box's MCP calls (ADR 0024), answered as the attempt that holds its work item.
  agentCalls?: AgentCalls;
  // The comments that reach an agent's run while it runs (ADR 0024).
  agentInbox?: AgentInbox;
  // The live text an agent's run streams (its turn's agent messages), for the Board's preview of the attempt.
  agentStream?(ref: AttemptRef, delta: string): void;
  gateway: Omit<GatewayDeps, "store">;
  // Wakes the reconciler (a launcher's exit hint).
  wake(): void;
  // A module's box op asked by a session's box, as the attempt that holds its work item now (runtime/box-ops.ts).
  boxOp?(ref: AttemptRef, module: string, op: string, body: unknown, session: { sandbox: SandboxId; gen: number; repos: string[]; defaultBase: boolean }): Promise<{ status: number; body: Record<string, unknown> }>;
  // A box's browser at an app it holds a session for (code/app-sessions.ts), as the launcher's box listener sends it.
  appRelay?(req: Request, app: string, path: string): Promise<Response>;
};

const MCP_MAX = 1024 * 1024;
const STREAM_MAX = 64 * 1024;
const StreamText = z.object({ text: z.string().min(1).max(32_000) });
// Evidence files (8 MB a call) come this way too.
const BOX_OP_MAX = 12 * 1024 * 1024;
const MODULE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OP = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MODEL_ROUTES: ModelRoute[] = ["responses", "chat/completions", "messages"];
const status = (n: number, text: string) => new Response(text, { status: n });
const ENDED_WHY = { ended: "this box's generation is no longer the running one", record: "this box's session record no longer parses" } as const;
const ended = (why: keyof typeof ENDED_WHY) => Response.json({ error: { code: 410, type: SANDBOX_ENDED, message: `${ENDED_WHY[why]}: its session is over` } }, { status: 410 });

/** What the owner does about each App gap, in the words a box's refusal and the GitHub connection's line both use. */
export const APP_SETUP = "#/connections/setup/github?flow=app";
export const APP_GAP: Record<AppGapKind, (repo: string) => string> = {
  not_set_up: () => `the owner creates it on the board at ${APP_SETUP}`,
  not_installed: (repo) => `it is not installed on ${repo}; the owner installs it there (${APP_SETUP})`,
  lacks: (repo) => `its installation on ${repo} has not accepted the permissions it asks; the owner accepts them in the App's installation settings on GitHub`,
  broken: () => `GitHub refuses its id or key; the owner removes it and creates it again (${APP_SETUP})`,
};

const digest = (s: string) => createHash("sha256").update(s).digest();

// GitHub names compare without case: a link's `Aiden-HQ/AidenHQ` is the run's `aiden-hq/aidenhq`.
// The local code host's `local` owner is exact: only GitHub names fold case.
const sameRepo = (a: string, b: string) => a === b || (!a.startsWith("local/") && !b.startsWith("local/") && a.toLowerCase() === b.toLowerCase());
/** Whether this box was given `repo`: an agent run's named repos, a coding session's own repo or its `also`. */
const givenRepo = (spec: SessionRow, repo: string): boolean =>
  spec.mode === "agent" ? spec.repos.some((r) => sameRepo(r, repo)) : sameRepo(spec.repo, repo) || spec.also.some((r) => sameRepo(r, repo));

export function sandboxRoutes(store: Store, d: SandboxDeps): SandboxRoute[] {
  const fromLauncher = (req: Request) => {
    const want = d.launcherKey();
    const got = req.headers.get(LAUNCHER_HEADER);
    return Boolean(want && got && timingSafeEqual(digest(want), digest(got)));
  };
  // The caller and, for a session, the record it was launched with, read in the token check's own transaction. A session whose
  // record no longer parses can never be served: its current generation is stopped as a `fault` in the same transaction (fenced by
  // the id and generation its token proved), and the reconciler is woken to end it, settle it and resume its attempt.
  const bearer = (req: Request) => /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  type Refused = { refused: CallerRefusal["refused"] | "record" };
  const resolve = async (req: Request): Promise<Who | Refused> => {
    const token = bearer(req);
    if (!token) return { refused: "token" };
    const out = await store.tx(async (tx): Promise<Who | Refused> => {
      const c = await verifySandboxToken(tx, token, d.read);
      if ("refused" in c) return c;
      if (c.kind === "check") {
        // A check speaks only for a model recipe's calls, on its own envelope.
        const { rows } = await tx.query("select spec from core.sandboxes where workspace_id = $1 and id = $2", [c.ws, c.sandbox]);
        const spec = CheckSpec.safeParse(rows[0]?.spec);
        return { c, spec: undefined, model: spec.success && spec.data.recipe.model === true, module: spec.success ? spec.data.module : undefined };
      }
      if (c.kind !== "session") return { c, spec: undefined };
      const { rows } = await tx.query("select spec, provider, agent_id::text as agent_id from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3", [c.ws, c.sandbox, c.gen]);
      if (!rows[0]) return { refused: "ended" };
      const spec = SessionRow.safeParse(rows[0].spec);
      if (spec.success) return { c, spec: spec.data, provider: String(rows[0].provider), agentId: typeof rows[0].agent_id === "string" ? rows[0].agent_id : undefined };
      const why = `its session record no longer parses (${(sessionRowError(rows[0].spec) ?? "").slice(0, 300)})`;
      await tx.query(
        `update core.sandboxes set stop_reason = 'fault', run_state = coalesce(run_state, '{}'::jsonb) || jsonb_build_object('stalled', $4::text), updated_at = now()
         where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running') and stop_reason is null`,
        [c.ws, c.sandbox, c.gen, why],
      );
      log("error", "sandbox", `${c.sandbox} generation ${c.gen} stopped: ${why}`);
      return { refused: "record" };
    });
    if ("refused" in out && out.refused === "record") d.wake();
    return out;
  };
  // A call read again later (after a mint, before an answer leaves): any refusal is a box that may have nothing.
  const caller = async (req: Request) => {
    const out = await resolve(req);
    return "refused" in out ? undefined : out;
  };
  type Who = { c: SandboxCaller; spec: SessionRow | undefined; provider?: string; model?: boolean; module?: string | undefined; agentId?: string | undefined };
  const box = (h: (who: Who, req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
    if (!fromLauncher(req)) return status(403, "forbidden");
    const who = await resolve(req);
    // A token that does not verify names no box; a box the kernel will never serve again is told so, terminally.
    if ("refused" in who) {
      if (who.refused === "token") return status(401, "unauthorized");
      // A work item with no live run now may have one again (a reassignment undone): the reconciler decides, the box waits.
      if (who.refused === "not_live") return new Response("this box's work item has no live run now; retry shortly", { status: 503, headers: { "retry-after": "5" } });
      return ended(who.refused);
    }
    return h(who, req, params);
  };
  // An agent run on a plan calls its box tools' models (self-review) on that plan; a coding session on the Claude plan calls none here.
  const boxProvider = (s: { spec: SessionRow; provider?: string | undefined }): BoxProvider | undefined =>
    s.provider === "openrouter" ? "openrouter" : (s.provider === "chatgpt" || s.provider === "claude") && s.spec.mode === "agent" ? s.provider : undefined;
  const session = (who: Who) => (who.c.kind === "session" && who.spec ? { c: who.c, spec: who.spec, provider: who.provider, agentId: who.agentId } : undefined);

  const models: SandboxRoute[] = MODEL_ROUTES.map((route) => ({
    method: "POST",
    pattern: `/sandbox/api/v1/${route}`,
    maxBody: BOX_BODY_MAX,
    stream: true,
    handler: box(async (who, req) => {
      // A model check calls any model the install's list prices (legacy's `check` token), billed to the check's envelope.
      if (who.c.kind === "check") return who.model && who.c.envelope ? forwardModel({ env: { ws: who.c.ws, id: who.c.envelope }, models: null, route, req, token: bearer(req) ?? "", ...(who.module ? { affinity: `${who.c.ws}:check:${who.module}` } : {}) }, { ...d.gateway, store }) : status(403, "forbidden");
      const s = session(who);
      if (!s || !s.c.envelope) return status(403, "forbidden");
      // The provider the session was launched on: OpenRouter, or for an agent run its plan. A coding session on the owner's
      // Claude plan calls Anthropic itself, on the login its box mounts: it has no model calls here.
      const provider = boxProvider(s);
      if (!provider) return status(403, `a session on ${s.provider} calls its vendor itself`);
      // A task that now holds outside code spends nothing more of the owner's Claude plan (ADR 0022).
      if (provider === "claude" && s.c.untrusted) return status(403, "this task holds code from outside its repositories: it gets no calls on the Claude plan");
      // An agent box searches the web as its agent may now (its `web.search` grant, checked on use), never on an untrusted task
      // (ADR 0022: it reaches no connection either).
      const ref = s.c.ref;
      const web = s.spec.mode === "agent" && s.spec.web && !s.c.untrusted && ref !== null && (await store.tx(async (tx) => (await authorize(tx, ref, { connection: "web", tool: "search" }, await d.gateway.limits(tx, ref.ws))).kind !== "refused"));
      // An agent run waits out a provider pause (its plan limit, a lost sign-in): its box's run state says so, for this generation.
      const box = { ws: s.c.ws, id: s.c.sandbox, gen: s.c.gen };
      const paused = s.spec.mode === "agent" ? (p: Pause) => store.tx(async (tx) => void (await tx.query("update core.sandboxes set run_state = coalesce(run_state, '{}'::jsonb) || jsonb_build_object('paused', $4::jsonb) where workspace_id = $1 and id = $2 and gen = $3", [box.ws, box.id, box.gen, JSON.stringify(p)]))) : undefined;
      // How the provider's answer ended a call for good, kept in the box's run state for the run's recovery (an agent run's own).
      const failed = s.spec.mode === "agent" ? (kind: string, message: string) => store.tx(async (tx) => void (await tx.query("update core.sandboxes set run_state = coalesce(run_state, '{}'::jsonb) || jsonb_build_object('provider', $4::jsonb) where workspace_id = $1 and id = $2 and gen = $3", [box.ws, box.id, box.gen, JSON.stringify({ kind, message: message.slice(0, 300) })]))) : undefined;
      return forwardModel({ env: { ws: s.c.ws, id: s.c.envelope }, models: s.spec.models, route, req, token: bearer(req) ?? "", web, provider, ...(s.agentId ? { affinity: `agent:${s.agentId}` } : {}), ...(paused ? { paused } : {}), ...(failed ? { failed } : {}) }, { ...d.gateway, store });
    }),
  }));

  const bundle = box(async (who, req, params) => {
    const s = session(who);
    if (!s) return status(403, "forbidden");
    // An agent run on a task that now holds code from outside gets no repo, whatever it was launched with.
    if (s.spec.mode === "agent" && who.c.untrusted) return status(403, "forbidden");
    const repo = `${params["owner"] ?? ""}/${params["repo"] ?? ""}`;
    // An agent run's repos (ADR 0024) come as a session's `also` do: the default branch, never a branch or base of its own.
    const code = s.spec.mode === "agent" ? undefined : s.spec;
    const own = code !== undefined && sameRepo(code.repo, repo);
    if (!givenRepo(s.spec, repo) || !(await repoScope(repo, { codeHost: d.codeHost, listed: s.spec.mode === "agent" ? (d.clone ?? d.listed) : d.listed }))) return status(403, "forbidden");
    const have = new URL(req.url).searchParams.get("have") ?? undefined;
    if (have !== undefined && !SHA.test(have)) return status(400, "have must be a full commit sha");
    let made: { file: string; done(): void };
    try {
      const { defaultBranch } = await d.git.fetch(repo, own ? code.base : undefined);
      const refs = ["HEAD", `refs/heads/${defaultBranch}`];
      const extra: string[] = [];
      if (own) {
        const branch = `refs/heads/${code.branch}`;
        if (code.branch !== defaultBranch && (await d.git.has(repo, branch))) refs.push(branch);
        if (!(await d.git.has(repo, code.base))) return status(409, "the session's base commit is not in its repository");
        extra.push(code.base);
      }
      made = await d.git.bundle(repo, refs, { ...(have ? { have } : {}), extra });
    } catch (e) {
      log("error", "sandbox", `the bundle of ${repo} failed`, e);
      return status(502, "the repository could not be fetched");
    }
    const reader = Bun.file(made.file).stream().getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            c.close();
            made.done();
          } else c.enqueue(value);
        } catch (e) {
          made.done();
          c.error(e);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
        made.done();
      },
    });
    return new Response(body, { headers: { "content-type": "application/octet-stream" } });
  });

  // The box's `gh` (image/bin/gh) asks for a token on the one repo it is about to read: the code host's, narrowed to contents and
  // pull requests (read), an hour at most, the exception [R:core.box-no-credentials] names. Refused for a caller that holds
  // code from outside the repository (`untrusted`, read again after the mint), for a repo outside the scope, and for org `local`.
  // The answer is never logged.
  const appGap = async (repo: string, gap: AppGapKind) => {
    await d.appNeed?.(repo, gap).catch((err: unknown) => log("error", "sandbox", "the GitHub App's need was not recorded:", err instanceof Error ? err.message : "failed"));
    return status(gap === "broken" ? 502 : 403, `gh in agent computers needs the GitHub App: ${APP_GAP[gap](repo)}. Tell the owner; this is not a product bug.`);
  };
  const gitToken = box(async (who, req) => {
    const s = session(who);
    if (!s || who.c.untrusted) return status(403, "forbidden");
    const body: unknown = await req.json().catch(() => undefined);
    const repo = typeof body === "object" && body !== null && "repo" in body && typeof body.repo === "string" ? body.repo.trim() : "";
    try {
      if (repoParts(repo)[0] === "local") return status(404, "a local repository has no GitHub");
    } catch {
      return status(400, "give the repository as org/name");
    }
    const out = await scopeRefusal(repo, d);
    if (out && !out.gap) {
      // The instance repository is never on the list (it changes only through apply): naming it as addable would be a dead end.
      const instance = d.instanceRepo?.();
      // Only a caller the GitHub gate lets read records the need: while autonomy is off, and for a third-party module's or
      // recipe-scoped run, it can name any repository and each name would otherwise leave a line and an owner notice. The
      // refusal it gets is unchanged.
      if (out.code === "out_of_scope" && !(instance && instance.toLowerCase() === repo.toLowerCase()) && !(await d.tokenRefusal(who.c)))
        await d.scopeNeed?.(repo, true).catch((err: unknown) => log("error", "sandbox", "the repository-list need was not recorded:", err instanceof Error ? err.message : "failed"));
      return status(out.code === "unavailable" ? 503 : 403, out.why);
    }
    const refused = await d.tokenRefusal(who.c);
    if (refused) return status(403, refused);
    if (!givenRepo(s.spec, repo)) return status(403, "forbidden");
    if (out?.gap) return appGap(repo, out.gap);
    let minted: { token: string; expiresAt: Date };
    try {
      minted = await d.codeHost.token(repo, "pulls");
    } catch (e) {
      // Only the App gives a box a token: what it lacks is the owner's to fix, said in one line the agent passes on.
      if (e instanceof AppGap) return appGap(repo, e.gap);
      log("error", "sandbox", `no GitHub token for ${repo}:`, e instanceof Error ? e.message : "failed");
      return status(502, `GitHub could not give a token for ${repo} just now: try again shortly`);
    }
    await d.appNeed?.(repo, null).catch(() => undefined);
    await d.scopeNeed?.(repo, false).catch(() => undefined);
    const again = await caller(req);
    if (!again || again.c.untrusted) return status(403, "forbidden");
    // Autonomy turned off or the repo left the scope while the mint was in flight: the credential is not released. The
    // repository is checked again too, as the allowlist may have refreshed after the first check but before GitHub
    // answered. [R:core.box-no-credentials]
    if (!(await repoScope(repo, d))) return status(403, "forbidden");
    if (!again.spec || !givenRepo(again.spec, repo)) return status(403, "forbidden");
    if (await d.tokenRefusal(again.c)) return status(403, "forbidden");
    return Response.json({ token: minted.token, expiresAt: minted.expiresAt.toISOString() }, { headers: { "cache-control": "no-store" } });
  });

  // An agent run's branch (ADR 0024), uploaded by `aidenhq publish` in its computer for `code.publish`: a bundle of the one commit,
  // staged in the kernel's cache under the run and branch. Only a trusted agent run, a repo in scope; the trust is read again
  // once it is staged, so a run marked untrusted meanwhile stages nothing.
  const upload = box(async (who, req, params) => {
    const s = session(who);
    if (!s || s.spec.mode !== "agent" || s.c.untrusted) return status(403, "forbidden");
    const named = `${params["owner"] ?? ""}/${params["repo"] ?? ""}`;
    const branch = new URL(req.url).searchParams.get("branch") ?? "";
    if (!branchName(branch)) return status(400, "give the branch to publish (?branch=)");
    // The instance repository is staged only for `aidenhq apply` (code.apply, which lands one module's files); every other repository for a publish.
    // Under its configured spelling, the one code.apply reads it by.
    const configured = d.instanceRepo?.();
    const instance = configured !== undefined && configured.toLowerCase() === named.toLowerCase();
    const repo = instance ? configured : named;
    const out = instance ? undefined : await scopeRefusal(repo, d, { write: true });
    if (out) return status(out.code === "unavailable" ? 503 : 403, out.why);
    // Only a run whose agent may publish code (or apply it, for the instance repository) stages anything in the kernel's cache.
    const granted = await store.pool.query(
      "select 1 from core.sandboxes s join core.grants g on g.workspace_id = s.workspace_id and g.agent_id = s.agent_id where s.workspace_id = $1 and s.id = $2 and g.connection = 'code' and g.tool = any($3)",
      [s.c.ws, s.c.sandbox, instance ? ["apply"] : ["publish", "publish_reviewed"]],
    );
    if (!granted.rowCount) return status(403, instance ? "this run's agent may not apply to the instance repository" : "this run's agent may not publish code");
    const dir = mkdtempSync(join(tmpdir(), "ahq-upload-"));
    const ref = stagedRef(s.c.sandbox, branch);
    let head: string | undefined;
    try {
      const file = join(dir, "branch.bundle");
      await Bun.write(file, await req.arrayBuffer());
      await d.git.fetch(repo);
      head = await d.git.stage(repo, file, ref);
    } catch (e) {
      log("error", "sandbox", `the upload of ${repo} failed`, e);
      return status(502, "the repository could not be fetched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (!head) return status(422, "the bundle is not one commit of this repository (aidenhq publish makes one)");
    const again = await caller(req);
    if (!again || again.c.untrusted) return status(403, "forbidden");
    return Response.json({ head }, { headers: { "cache-control": "no-store" } });
  });

  const mcp = box(async (who, req) => {
    const trusted = async () => {
      const again = await caller(req);
      return Boolean(again && !again.c.untrusted);
    };
    if (who.spec?.mode === "agent") return d.agentCalls ? serveAgentMcp(who.c, req, { calls: d.agentCalls, again: async () => (await caller(req))?.c }) : status(503, "this kernel answers no agent box");
    return serveMcp(who.c, req, {
      tools: d.tools,
      render: d.render,
      trusted,
    });
  });

  // An agent run's inbox: only an agent box asks, as the attempt that holds its work item now.
  const wakes = inputWakes(store);
  const input = (ack: boolean) =>
    box(async (who, req) => {
      if (who.spec?.mode !== "agent") return status(403, "forbidden");
      if (!d.agentInbox) return status(503, "this kernel answers no agent box");
      return ack ? serveAck(who.c, req, { inbox: d.agentInbox }) : serveInput(who.c, req, { inbox: d.agentInbox, wakes, again: async () => (await caller(req))?.c });
    });

  // Whether this box is the first generation of the first box on its workspace volume: nothing ran there before it.
  const firstOnVolume = async (c: SandboxCaller) => {
    if (c.gen !== 1) return false;
    const { rows } = await store.pool.query(
      `select s.volume is not null and not exists (select 1 from core.sandboxes p where p.workspace_id = s.workspace_id and p.volume = s.volume and p.id <> s.id and p.created_at <= s.created_at) as first
       from core.sandboxes s where s.workspace_id = $1 and s.id = $2`,
      [c.ws, c.sandbox],
    );
    return rows[0]?.first === true;
  };

  // An agent run's live text, published as the attempt that holds its work item now: a preview only, never kept.
  const streamed = box(async (who, req) => {
    if (who.spec?.mode !== "agent" || who.c.kind !== "session") return status(403, "forbidden");
    if (!who.c.ref) return status(503, "the run is between attempts; retry shortly");
    const body = StreamText.safeParse(await req.json().catch(() => undefined));
    if (!body.success) return status(400, "send {text}");
    d.agentStream?.(who.c.ref, body.data.text);
    return new Response(null, { status: 204 });
  });

  // A module's box op (legacy's job tools, same path): only a trusted session whose work item an attempt holds now asks, and the
  // module answers from the kernel's record of that attempt, never from what the box names. The answer may hold a released
  // secret, so it is never logged or cached.
  const boxOp = box(async (who, req, params) => {
    const s = session(who);
    const op = d.boxOp;
    // A coding session's or an agent run's box (legacy's job tools were its agents' own); never an untrusted one.
    if (!s || !op || s.c.untrusted) return status(403, "forbidden");
    if (!s.c.ref) return new Response("the session's work item is between attempts; retry shortly", { status: 503, headers: { "retry-after": "2" } });
    const module = params["module"] ?? "";
    const name = params["op"] ?? "";
    if (!MODULE.test(module) || !OP.test(name)) return status(404, "no such op");
    const body: unknown = await req.json().catch(() => undefined);
    // An agent run's repos are brought at their default branch's head (ADR 0024), but onto its task's workspace, which keeps
    // what earlier runs left checked out: they started at that head only in the first box on a fresh workspace.
    const repos = s.spec.mode === "agent" ? { repos: s.spec.repos, defaultBase: await firstOnVolume(s.c) } : { repos: [s.spec.repo], defaultBase: s.spec.base === s.spec.computerFrom };
    const r = await op(s.c.ref, module, name, body, { sandbox: s.c.sandbox, gen: s.c.gen, ...repos });
    // The box is read again before the answer leaves: a session ended, relaunched or marked untrusted meanwhile gets nothing.
    const again = await caller(req);
    if (!again || again.c.kind !== "session" || again.c.untrusted || again.c.ref?.attempt !== s.c.ref.attempt) return status(403, "forbidden");
    return Response.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
  });

  // A box's browser at an app (<app>.app-session.localhost at the box listener): only the launcher sends it, and the session's
  // own cookie, re-checked on every request, says which box it is. No box token comes with a browser's request.
  const appRelay = async (req: Request, params: Record<string, string>) => {
    if (!fromLauncher(req)) return status(403, "forbidden");
    if (!d.appRelay) return status(404, "no app sessions here");
    const app = params["app"] ?? "";
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(app)) return status(404, "not found");
    return d.appRelay(req, app, params["*"] ?? "");
  };

  const routes: SandboxRoute[] = [
    ...models,
    ...(["GET", "HEAD"] as const).flatMap((method) => [
      { method, pattern: "/sandbox/app-session/:app", stream: true, handler: appRelay },
      { method, pattern: "/sandbox/app-session/:app/*", stream: true, handler: appRelay },
    ]),
    // A sign-in answers only once its browser job ends (minutes): the connection's idle cut is off for it.
    { method: "POST", pattern: "/sandbox/v1/jobtools/module/:module/:op", maxBody: BOX_OP_MAX, stream: true, handler: boxOp },
    {
      method: "GET",
      pattern: "/sandbox/api/v1/models",
      handler: box(async (who) => {
        const s = session(who);
        return s ? modelList(s.spec.models, d.gateway.price, boxProvider(s)) : status(403, "forbidden");
      }),
    },
    // A read may run up to its connection's timeout before the answer's first byte.
    { method: "POST", pattern: "/sandbox/mcp", maxBody: MCP_MAX, stream: true, handler: mcp },
    // A stateless server has no stream to offer: 405 tells a client not to reconnect for one.
    { method: "GET", pattern: "/sandbox/mcp", handler: box(async () => new Response("this server answers POST only", { status: 405, headers: { allow: "POST" } })) },
    // A long poll: the connection may stay silent until a comment arrives.
    { method: "GET", pattern: "/sandbox/input", stream: true, handler: input(false) },
    { method: "POST", pattern: "/sandbox/input/ack", maxBody: 4096, handler: input(true) },
    { method: "POST", pattern: "/sandbox/stream", maxBody: STREAM_MAX, handler: streamed },
    { method: "GET", pattern: "/sandbox/git/:owner/:repo/bundle", stream: true, handler: bundle },
    { method: "POST", pattern: "/sandbox/git/:owner/:repo/publish", maxBody: BOX_BODY_MAX, handler: upload },
    { method: "POST", pattern: "/sandbox/git-token", maxBody: 4096, handler: gitToken },
    {
      method: "POST",
      pattern: "/sandbox/hint",
      async handler(req) {
        if (!fromLauncher(req)) return status(403, "forbidden");
        const h = Hint.safeParse(await req.json().catch(() => undefined));
        if (!h.success) return status(400, "bad hint");
        d.wake();
        return new Response(null, { status: 204 });
      },
    },
  ];
  return routes.map((r) => ({
    ...r,
    async handler(req, params) {
      const res = await r.handler(req, params);
      const headers = new Headers(res.headers);
      headers.set(KERNEL_ANSWER, "1");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    },
  }));
}
