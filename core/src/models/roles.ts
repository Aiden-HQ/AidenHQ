import { ROLES, type AgentModels, type ModelPick, type Picks, type ProviderId, type Role } from "./types.ts";

const ROLE_ID = /^role:(.+)$/;
const isRole = (s: string): s is Role => ROLES.some((r) => r === s);

/** A role's pick on a provider: its own, overridden by the install's; `chat` falls back to `default`. */
function pickFor(role: Role, picks: Picks, override: Partial<Picks> = {}): ModelPick {
  if (role === "chat") return override.chat ?? picks.chat ?? override.default ?? picks.default;
  return override[role] ?? picks[role];
}

export type Resolved = { kind: "pick"; pick: ModelPick } | { kind: "literal"; model: string } | { kind: "bad_role"; role: string };

/** `role:<name>` through the picks, or a literal model id (which the caller checks against the active catalog). */
export function resolveId(modelOrRole: string, picks: Picks, override?: Partial<Picks>): Resolved {
  const m = ROLE_ID.exec(modelOrRole);
  if (!m) return { kind: "literal", model: modelOrRole };
  const role = m[1] ?? "";
  return isRole(role) ? { kind: "pick", pick: pickFor(role, picks, override) } : { kind: "bad_role", role };
}

/** An agent's workload pick for the active provider, else that provider's pick for the role: an id kept for another provider is never sent. */
export function agentPick(models: AgentModels, role: Role, on: { provider: ProviderId; picks: Picks; override: Partial<Picks> }): { pick: ModelPick; own: boolean } {
  const own = models[on.provider];
  return own ? { pick: own, own: true } : { pick: pickFor(role, on.picks, on.override), own: false };
}
