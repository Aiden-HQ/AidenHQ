// The kernel's shared HTTP and secret helpers: one copy of each, used by every listener.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** A secret against its expected value, in constant time; an empty expected value matches nothing. */
export function safeEqual(given: string, want: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(want);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

/** The Authorization header's credential, with or without its Bearer scheme. */
export const bearer = (req: IncomingMessage) => String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();

export const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void =>
  void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

/** An error a listener answers with its status and type. */
export const httpError = (status: number, type: string, message: string) => Object.assign(new Error(message), { status, type });

/** A raw body of at most `max` bytes; past that, the listener's own 413. */
export async function readBody(req: IncomingMessage, max: number, tooLarge: () => Error = () => httpError(413, "too_large", "too large")) {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw tooLarge(); chunks.push(c); }
  return Buffer.concat(chunks);
}
