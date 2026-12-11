// An HTTP date starts with a day name in all three forms RFC 9110 accepts; an ISO date or other text is not one.
const HTTP_DATE = /^[A-Za-z]{3,9},? /;

/** A vendor's `Retry-After` (any header case): delay seconds or an HTTP date, as milliseconds from `now`; undefined when it sends neither. */
export function retryAfterMs(headers: Record<string, string>, now: number = Date.now()): number | undefined {
  const sent = Object.entries(headers).find(([k]) => k.toLowerCase() === "retry-after")?.[1]?.trim();
  if (!sent) return undefined;
  if (/^\d+$/.test(sent)) return Number(sent) * 1000;
  const at = HTTP_DATE.test(sent) ? Date.parse(sent) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** The wait before try `n` (0 first): `firstMs`, doubling each try, never over `maxMs`. */
export const backoff = (n: number, { firstMs, maxMs }: { firstMs: number; maxMs: number }): number => Math.min(firstMs * 2 ** n, maxMs);
