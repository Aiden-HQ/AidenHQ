import { z } from "zod";

const LIST_MS = 10 * 60_000;
const ZdrList = z.looseObject({
  data: z.array(z.looseObject({ model_id: z.string(), tag: z.string(), pricing: z.looseObject({ prompt: z.coerce.number() }), safety_retention: z.boolean().optional() })),
});

/**
 * The strict rule for a call whose words must be kept nowhere. `zdr: true` alone also admits "Safety Retention" endpoints on an
 * account that allows them (https://openrouter.ai/docs/guides/features/zdr.md), so such a call is also pinned (`only`) to the
 * endpoints the public ZDR list marks as keeping nothing: those of `model`, with their input price per unit. Empty when it has
 * none; throws when the list can't be read. Either way the call is not made.
 */
export function privateEndpoints(upstream: string): (model: string, signal?: AbortSignal) => Promise<{ tag: string; price: number }[]> {
  let list: { at: number; data: z.infer<typeof ZdrList>["data"] } | undefined;
  return async (model, signal) => {
    if (!list || Date.now() - list.at > LIST_MS) {
      const res = await fetch(`${upstream}/endpoints/zdr`, { signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]) });
      if (!res.ok) throw new Error(`OpenRouter's zero data retention list answered ${res.status}`);
      list = { at: Date.now(), data: ZdrList.parse(await res.json()).data };
    }
    return list.data.filter((e) => e.model_id === model && e.safety_retention === false).map((e) => ({ tag: e.tag, price: e.pricing.prompt }));
  };
}
