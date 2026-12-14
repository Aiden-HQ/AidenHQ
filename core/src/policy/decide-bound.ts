import type { RequestFacts, RequestRefusal, ToolOutside } from "../kinds/index.ts";

/**
 * The request step under a `service` or `represent` policy (a bound run answering an outsider): only the bound reply and the
 * offer's capabilities. Lane 0 stub: a revoked policy refuses, the bound reply passes, anything else is not offered.
 */
export function boundRule(c: RequestFacts): RequestRefusal | undefined {
  if (c.policy?.revoked) return { code: "request_revoked", why: "this conversation's service was switched off or narrowed" };
  if (c.call.boundReply) return undefined;
  return { code: "not_offered", why: `${c.call.connection}.${c.call.tool} is not part of the service this conversation is using` };
}

/**
 * The resource and transition a consequential capability call acts on, from its prepared arguments as the connector declares
 * them; refused when they name none it allows. Lane 0 stub: the arguments as a whole, the first declared transition.
 */
export function actionOf(o: ToolOutside, args: unknown): { resource: string; transition: string } | { refused: string } {
  return { resource: JSON.stringify(args ?? null), transition: o.transitions[0] ?? "" };
}
/** The arguments a consequential call's action digest binds: normalized against the capability's `args` schema. Lane 0 stub: as given. */
export const normalizedArgs = (_o: ToolOutside, args: unknown): unknown => args;
