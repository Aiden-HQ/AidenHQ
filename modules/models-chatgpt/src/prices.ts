// API-equivalent prices (USD per million tokens) for the ChatGPT plan's models: an estimate the gateway reserves and settles
// a call at, so the spend limit applies; the plan itself bills nothing per call (Costs say "estimate, paid by your plan").
// A model the table doesn't name is priced as its family (luna or sol), else as the dearest row: never refused, never free.
import type { Price } from "../../../kernel/sdk/src/provider.ts";

const LUNA: Price = { in: 0.5, cached_in: 0.05, out: 4, max_output: 128_000 };
const SOL: Price = { in: 5, cached_in: 0.5, out: 30, max_output: 128_000 };

export const priceOf = (id: string): Price => (/-luna(-|$)/.test(id) ? LUNA : SOL);
