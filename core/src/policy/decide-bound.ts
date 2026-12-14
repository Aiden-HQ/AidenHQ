import type { RequestFacts, RequestRefusal } from "../kinds/index.ts";

/**
 * The request step under a `service` or `represent` policy (a bound run answering an outsider): only the bound reply and the
 * offer's capabilities. Lane 0 stub: a revoked policy refuses, the bound reply passes, anything else is not offered.
 */
export function boundRule(c: RequestFacts): RequestRefusal | undefined {
  if (c.policy?.revoked) return { code: "request_revoked", why: "this conversation's service was switched off or narrowed" };
  if (c.call.boundReply) return undefined;
  return { code: "not_offered", why: `${c.call.connection}.${c.call.tool} is not part of the service this conversation is using` };
}
