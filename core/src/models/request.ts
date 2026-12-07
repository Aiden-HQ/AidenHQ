import type { RequestBody, TurnRequest } from "./types.ts";

/** The one provider-neutral request body; each provider's `send` only finishes it for its vendor. */
export function buildRequest(r: TurnRequest): { body: RequestBody; affinity: string } {
  return {
    affinity: r.affinity,
    body: {
      model: r.model,
      // Nothing is stored upstream, so reasoning comes back encrypted for the next turn to send.
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      instructions: r.instructions,
      input: r.input,
      ...(r.maxOutput > 0 ? { max_output_tokens: r.maxOutput } : {}),
      ...(r.effort ? { reasoning: { effort: r.effort } } : {}),
      // The hosted search is the Responses API's own `web_search` tool; a provider whose vendor names it otherwise renames it.
      ...(r.tools.length || r.web
        ? { tools: [...r.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })), ...(r.web ? [{ type: "web_search" }] : [])] }
        : {}),
    },
  };
}
