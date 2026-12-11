import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AgentId, AttemptId, SandboxId, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// One frame for every token family: `<prefix><base64url body>.<HMAC(domain + body)>`; the domain keeps one family's
// token from verifying as another's. The agent family's domain is "" so live agent tokens stay valid. That leaves one
// gap, not exploitable: a capability MAC over body B is also the agent MAC over body "ahqm_" + B, but that text decodes
// to shifted bytes that never name a running attempt and fence. A new family takes its own non-empty domain that no
// base64url text can spell (one with ":").
function sealed(key: string, prefix: string, domain: string) {
  if (key.length < 32) throw new Error("agent_token_key must be at least 32 characters");
  const sign = (body: string) => createHmac("sha256", key).update(`${domain}${body}`).digest("base64url");
  return {
    seal: (claim: string): string => {
      const body = Buffer.from(claim).toString("base64url");
      return `${prefix}${body}.${sign(body)}`;
    },
    /** The claim text, or undefined when the token isn't this family's or its MAC is wrong. */
    open(token: string): string | undefined {
      if (!token.startsWith(prefix)) return undefined;
      const [body, mac, extra] = token.slice(prefix.length).split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      // Compare the encoded text, so a non-canonical encoding of the right bytes is refused too.
      const want = Buffer.from(sign(body));
      const got = Buffer.from(mac);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      return Buffer.from(body, "base64url").toString("utf8");
    },
  };
}

// `<id>.<n>` claims: the id and a whole number after the last dot.
function idAndNumber(claim: string): { id: string; n: number } | undefined {
  const dot = claim.lastIndexOf(".");
  const n = Number(claim.slice(dot + 1));
  return dot <= 0 || !Number.isInteger(n) ? undefined : { id: claim.slice(0, dot), n };
}

function json<T>(schema: z.ZodType<T>, claim: string): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(claim));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // ignore: a body that is not JSON was never minted here.
    return undefined;
  }
}

const Row = z.object({ workspace: WorkspaceId, agent: AgentId, task: TaskId, attempt: AttemptId });
export type AgentTokenClaims = z.infer<typeof Row>;

// Stateless: the token names (attempt, fence) and lives only while that attempt row is running at that fence.
export function agentTokens(key: string) {
  const frame = sealed(key, "ahqa_", "");
  return {
    mint: (attempt: AttemptId, fence: number): string => frame.seal(`${attempt}.${fence}`),
    async verify(tx: Tx, token: string): Promise<AgentTokenClaims | undefined> {
      const opened = frame.open(token);
      const claim = opened === undefined ? undefined : idAndNumber(opened);
      if (claim === undefined) return undefined;
      const { rows } = await tx.query(
        "select workspace_id as workspace, agent_id as agent, task_id as task, id as attempt from core.attempts where id = $1 and state = 'running' and fence = $2",
        [claim.id, claim.n],
      );
      return rows[0] === undefined ? undefined : Row.parse(rows[0]);
    },
  };
}

const CapClaim = z.object({ worker: z.string().min(1), gen: z.number().int().nonnegative() });
export type CapClaims = z.infer<typeof CapClaim>;

// A module worker's capability token, minted at each worker start: it names the worker and its generation. The module
// host refuses any generation but the worker's current one.
export function capTokens(key: string) {
  const frame = sealed(key, "ahqm_", "ahqm_");
  return {
    mint: (worker: string, gen: number): string => frame.seal(JSON.stringify({ worker, gen })),
    verify(token: string): CapClaims | undefined {
      const opened = frame.open(token);
      return opened === undefined ? undefined : json(CapClaim, opened);
    },
  };
}

// A sandbox's one credential, bound to its id and generation. Only the MAC lives here (identity sits below work); the
// row and owner checks are `sandbox`'s verifySandboxToken.
export function sandboxTokens(key: string) {
  const frame = sealed(key, "ahqs_", "sandbox:");
  return {
    mint: (id: SandboxId, gen: number): string => frame.seal(`${id}.${gen}`),
    read(token: string): { id: SandboxId; gen: number } | undefined {
      const opened = frame.open(token);
      const claim = opened === undefined ? undefined : idAndNumber(opened);
      const id = SandboxId.safeParse(claim?.id);
      if (claim === undefined || claim.n < 1 || !id.success) return undefined;
      return { id: id.data, gen: claim.n };
    },
  };
}

// `reset`: the link lets an existing member choose a new password; an invitation has none and never does.
const InviteClaim = z.object({ workspace: WorkspaceId, email: z.string(), until: z.number(), issued: z.number(), reset: z.literal(true).optional() });
type InviteClaims = z.infer<typeof InviteClaim>;

// An invitation to one address, stateless. It is spent by the account it creates (an address has one account), so a
// second use finds the address taken. `issued` ties it to the address's newest invitation (`core.invites`): a newer link
// replaces it.
export function inviteTokens(key: string) {
  const frame = sealed(key, "ahqi_", "invite:");
  return {
    mint: (claim: InviteClaims): string => frame.seal(JSON.stringify(claim)),
    read(token: string): InviteClaims | undefined {
      const opened = frame.open(token);
      return opened === undefined ? undefined : json(InviteClaim, opened);
    },
  };
}
