// The kernel's routes this channel uses, with its own token: its card (and this channel's tokens for it) and a decision.
import { kernelClient as baseClient } from "./aidenhq-sdk/kernel-client.js";
import type { Tokens } from "./store.js";

export type Card = { id: string; identifier: string; sentence: string; requestedBy?: string; target?: string; changes?: string; reads?: string; cost?: string; details?: string; tokens?: Tokens };

export function kernelClient(url: string, token: string, f: typeof fetch = fetch) {
  const { raw } = baseClient(url, token, { fetcher: f, timeoutMs: 5_000 }); // the router gives a transport 30 s
  return {
    /** One pending card with the tokens minted for this channel; null once it is no longer pending (404). */
    card: async (id: string): Promise<Card | null> => {
      const r = await raw("GET", `/v1/channel/cards?card=${encodeURIComponent(id)}`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`GET /v1/channel/cards -> ${r.status}`);
      const c = Array.isArray(r.json?.cards) ? r.json.cards[0] : undefined;
      // Tokens bind to the card they were minted for: a card other than the one asked for is never used.
      return c?.id === id ? c : null;
    },
    /** The kernel's answer to a decision token, status and body as it gave them (the board passes them on). */
    decide: (token: string) => raw("POST", "/v1/channel/decide", { token, sender: "push" }),
  };
}
export type Kernel = ReturnType<typeof kernelClient>;
