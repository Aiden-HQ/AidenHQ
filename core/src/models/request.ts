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
      ...(r.tools.length
        ? { tools: r.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })) }
        : {}),
    },
  };
}
