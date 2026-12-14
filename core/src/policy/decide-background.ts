import type { RequestFacts, RequestRefusal } from "../kinds/index.ts";

/**
 * The request step under a `background` policy (owner work an outsider's message caused): no send to a person, no egress
 * read, and every external write through the fail-closed disclosure review. Lane 0 stub: allows, as today.
 */
export function backgroundRule(_c: RequestFacts): RequestRefusal | undefined {
  return undefined;
}
