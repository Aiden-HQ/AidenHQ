import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AgentId, AttemptId, SandboxId, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const PREFIX = "ahqa_";
const Row = z.object({ workspace: WorkspaceId, agent: AgentId, task: TaskId, attempt: AttemptId });
export type AgentTokenClaims = z.infer<typeof Row>;

// Stateless: the token names (attempt, fence) and lives only while that attempt row is running at that fence.
export function agentTokens(key: string) {
  if (key.length < 32) throw new Error("agent_token_key must be at least 32 characters");
  const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  return {
    mint(attempt: AttemptId, fence: number): string {
      const body = Buffer.from(`${attempt}.${fence}`).toString("base64url");
      return `${PREFIX}${body}.${sign(body)}`;
    },
    async verify(tx: Tx, token: string): Promise<AgentTokenClaims | undefined> {
      if (!token.startsWith(PREFIX)) return undefined;
      const [body, mac, extra] = token.slice(PREFIX.length).split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      // Compare the encoded text, so a non-canonical encoding of the right bytes is refused too.
      const want = Buffer.from(sign(body));
      const got = Buffer.from(mac);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      const claim = Buffer.from(body, "base64url").toString("utf8");
      const dot = claim.lastIndexOf(".");
      const fence = Number(claim.slice(dot + 1));
      if (dot <= 0 || !Number.isInteger(fence)) return undefined;
      const { rows } = await tx.query(
        "select workspace_id as workspace, agent_id as agent, task_id as task, id as attempt from core.attempts where id = $1 and state = 'running' and fence = $2",
        [claim.slice(0, dot), fence],
      );
      return rows[0] === undefined ? undefined : Row.parse(rows[0]);
    },
  };
}

const CAP = "ahqm_";
const CapClaim = z.object({ worker: z.string().min(1), gen: z.number().int().nonnegative() });
export type CapClaims = z.infer<typeof CapClaim>;

// A module worker's capability token, minted at each worker start: it names the worker and its generation, and the MAC
// covers the prefix too, so it never verifies as an agent token or the other way round. The module host refuses any
// generation but the worker's current one.
export function capTokens(key: string) {
  if (key.length < 32) throw new Error("agent_token_key must be at least 32 characters");
  const sign = (body: string) => createHmac("sha256", key).update(`${CAP}${body}`).digest("base64url");
  return {
    mint(worker: string, gen: number): string {
      const body = Buffer.from(JSON.stringify({ worker, gen })).toString("base64url");
      return `${CAP}${body}.${sign(body)}`;
    },
    verify(token: string): CapClaims | undefined {
      if (!token.startsWith(CAP)) return undefined;
      const [body, mac, extra] = token.slice(CAP.length).split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      const want = Buffer.from(sign(body));
      const got = Buffer.from(mac);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      try {
        const claim = CapClaim.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
        return claim.success ? claim.data : undefined;
      } catch {
        // ignore: a body that is not JSON was never minted here.
        return undefined;
      }
    },
  };
}

const BOX = "ahqs_";

// A sandbox's one credential, bound to its id and generation. Only the MAC lives here (identity sits below work); the
// row and owner checks are `sandbox`'s verifySandboxToken. The MAC covers a "sandbox" domain string, so it never
// verifies as an agent or capability token, nor the other way round.
export function sandboxTokens(key: string) {
  if (key.length < 32) throw new Error("agent_token_key must be at least 32 characters");
  const sign = (body: string) => createHmac("sha256", key).update(`sandbox:${body}`).digest("base64url");
  return {
    mint(id: SandboxId, gen: number): string {
      const body = Buffer.from(`${id}.${gen}`).toString("base64url");
      return `${BOX}${body}.${sign(body)}`;
    },
    read(token: string): { id: SandboxId; gen: number } | undefined {
      if (!token.startsWith(BOX)) return undefined;
      const [body, mac, extra] = token.slice(BOX.length).split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      const want = Buffer.from(sign(body));
      const got = Buffer.from(mac);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      const claim = Buffer.from(body, "base64url").toString("utf8");
      const dot = claim.lastIndexOf(".");
      const gen = Number(claim.slice(dot + 1));
      const id = SandboxId.safeParse(claim.slice(0, dot));
      if (dot <= 0 || !Number.isInteger(gen) || gen < 1 || !id.success) return undefined;
      return { id: id.data, gen };
    },
  };
}

const INVITE = "ahqi_";
// `reset`: the link lets an existing member choose a new password; an invitation has none and never does.
const InviteClaim = z.object({ workspace: WorkspaceId, email: z.string(), until: z.number(), issued: z.number(), reset: z.literal(true).optional() });
type InviteClaims = z.infer<typeof InviteClaim>;

// An invitation to one address, stateless: the MAC covers an "invite" domain string. It is spent by the account it
// creates (an address has one account), so a second use finds the address taken. `issued` ties it to the address's newest
// invitation (`core.invites`): a newer link replaces it.
export function inviteTokens(key: string) {
  if (key.length < 32) throw new Error("agent_token_key must be at least 32 characters");
  const sign = (body: string) => createHmac("sha256", key).update(`invite:${body}`).digest("base64url");
  return {
    mint(claim: InviteClaims): string {
      const body = Buffer.from(JSON.stringify(claim)).toString("base64url");
      return `${INVITE}${body}.${sign(body)}`;
    },
    read(token: string): InviteClaims | undefined {
      if (!token.startsWith(INVITE)) return undefined;
      const [body, mac, extra] = token.slice(INVITE.length).split(".");
      if (!body || !mac || extra !== undefined) return undefined;
      const want = Buffer.from(sign(body));
      const got = Buffer.from(mac);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      try {
        const claim = InviteClaim.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
        return claim.success ? claim.data : undefined;
      } catch {
        // ignore: a body that is not JSON was never minted here.
        return undefined;
      }
    },
  };
}
