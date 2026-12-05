// What Slack's connection adds to the pass-through (src/vendor/proxy.ts): Slack's OAuth shapes, the draft tool's argument pin, and the search folded into one query (Slack drops reaction filters from `filters`). A filters-only `hasmy::` reaction search is answered from reactions.list instead (src/reactions.ts).
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { planReactionSearch } from "./reactions.js";
import { TOOL_SCOPES } from "./scopes.js";

export const READ_SCOPES = [
  "search:read.public", "search:read.private", "search:read.im", "search:read.mpim", "search:read.users", "search:read.files",
  "channels:history", "channels:read", "groups:history", "groups:read", "im:history", "im:read", "mpim:history", "mpim:read",
  "users:read", "users:read.email", "users.profile:read", "usergroups:read", "emoji:read", "files:read", "canvases:read", "lists:read", "reactions:read",
];
export const WRITE_SCOPES = ["chat:write", "reactions:write", "channels:write", "groups:write", "im:write", "mpim:write", "files:write", "canvases:write", "lists:write"];

/** What summoning acts with as the owner (slack-live src/summon.ts): pre-selected on Connect once the instance has its bot (advanced). */
export const SUMMON_SCOPES = ["chat:write", "reactions:write"];
export const connectScopes = (advanced: boolean): string[] => (advanced ? [...READ_SCOPES, ...SUMMON_SCOPES] : READ_SCOPES);

export function slackAnswer(json: Record<string, unknown>): Record<string, unknown> {
  if (json.ok === false) return { error: String(json.error ?? "refused") };
  const src = (json.authed_user as Record<string, unknown> | undefined)?.access_token ? (json.authed_user as Record<string, unknown>) : json;
  const user = (json.authed_user as Record<string, unknown> | undefined)?.id ?? src.id ?? json.user_id;
  const team = (json.team as { id?: unknown } | undefined)?.id;
  return {
    access_token: src.access_token,
    refresh_token: src.refresh_token,
    expires_in: src.expires_in ?? json.expires_in,
    scope: src.scope,
    ...(typeof user === "string" ? { user_id: user } : {}),
    ...(typeof team === "string" ? { team_id: team } : {}),
  };
}

/** The draft tool: a draft in the owner's own Drafts & Sent. Only its documented arguments pass, so it stays a draft. */
export const DRAFT_TOOL = "slack_send_message_draft";
const DRAFT_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    channel_id: { type: "string", description: "The channel or DM conversation id to draft in (C… or D…)." },
    message: { type: "string", description: "The draft's text." },
    thread_ts: { type: "string", description: "The parent message timestamp, for a reply draft." },
  },
  required: ["channel_id", "message"],
};
const DRAFT_ARGS = Object.keys(DRAFT_INPUT.properties ?? {});

/** The plain writes the module declares (module.yaml tools.write): listed even when a workspace's session doesn't serve one, so a call reaches `one()`'s scope need instead of the tool being invisible. */
export const DECLARED_WRITES: Tool[] = [
  {
    name: DRAFT_TOOL,
    description: `Save a draft message in a Slack channel or DM as the owner, without sending it. It names the workspace it is for with \`workspace\` (a team id). A workspace whose sign-in lacks ${TOOL_SCOPES[DRAFT_TOOL]} doesn't serve it yet: select ${TOOL_SCOPES[DRAFT_TOOL]} under the workspace's Change access (its app's User Token Scopes) and Connect again.`,
    // A write names its workspace (workspaces.call refuses one without): the later tools hook adds the property.
    inputSchema: { ...DRAFT_INPUT, required: [...(DRAFT_INPUT.required ?? []), "workspace"] },
  },
];

/** Appends the declared writes an upstream session doesn't list, answering their names. Kept in the session's own tool array, not the `tools` hook, so `/mcp/read` still filters them out as writes. */
export function addDeclaredWrites(tools: Tool[]): string[] {
  const listed = new Set(tools.map((t) => t.name));
  const added = DECLARED_WRITES.filter((t) => !listed.has(t.name));
  tools.push(...added);
  return added.map((t) => t.name);
}

const SEARCH_TOOLS = new Set(["slack_search_public", "slack_search_public_and_private"]);

/** The search as one query: the caller's `query`, then `keywords`, `filters` and `natural_language_query`. Slack drops `has::`/`hasmy::` from `filters`, and a modifier only qualifies the term clause it sits in, so a lifted reaction modifier would lose the `in:<#channel>` scope it shared. A filters-only search is left as sent (folding it would leave no term clause); the filters-only `hasmy::<emoji>:` case never gets here (answered from `reactions.list`). Structured arguments stay as sent. */
function searchQuery(args: Record<string, unknown>): string | undefined {
  const own = typeof args.query === "string" ? args.query : undefined;
  const keywords = Array.isArray(args.keywords) ? args.keywords.filter((k): k is string => typeof k === "string" && Boolean(k.trim())).map((k) => k.trim()) : [];
  // `filters` is a string per the tool docs; an array is accepted too (some clients send one), as the reaction planner does, so no modifier is lost.
  const filters = typeof args.filters === "string" ? args.filters.trim() : Array.isArray(args.filters) ? args.filters.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim()).join(" ") : "";
  const natural = typeof args.natural_language_query === "string" ? args.natural_language_query.trim() : "";
  if (!own?.trim() && !keywords.length && !natural) return own;
  return [own?.trim(), ...keywords, filters, natural].filter(Boolean).join(" ");
}

export function upstreamArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === DRAFT_TOOL) {
    const extra = Object.keys(args).filter((k) => !DRAFT_ARGS.includes(k));
    if (extra.length) throw new Error(`refused draft arguments: ${extra.join(", ")}`);
    return args;
  }
  if (!SEARCH_TOOLS.has(name)) return args;
  // A filters-only reaction search has no term clause Slack can match: upstream it returns the empty, uncursored page this module replaces. The interceptor answers it first; anything reaching here (a batched or direct proxy call) is refused rather than answered with that page.
  const plan = planReactionSearch(name, args);
  if (plan.kind !== "pass") throw new Error(`a filters-only ${plan.filter} search is answered from reactions.list, not sent upstream; call it on its own`);
  const query = searchQuery(args);
  // An array was folded into the query above; forward `filters` as a string, which an upstream following the schema accepts.
  const joined = Array.isArray(args.filters) ? args.filters.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim()).join(" ") : undefined;
  // An array with nothing usable has no string form: the field is dropped, not sent as `filters: ""`.
  const next: Record<string, unknown> = { ...args, ...(query !== undefined && query !== args.query ? { query } : {}) };
  if (joined !== undefined) {
    if (joined) next.filters = joined;
    else delete next.filters;
  }
  const same = Object.keys(args).length === Object.keys(next).length && Object.keys(next).every((k) => next[k] === args[k]);
  return same ? args : next;
}

export { HOSTED_BOT_SCOPES, HOSTED_USER_SCOPES, TOOL_SCOPES } from "./scopes.js";
