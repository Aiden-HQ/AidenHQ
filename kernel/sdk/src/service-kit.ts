// A module service's small plumbing: its logger, its settings and secrets, and its HTTP replies. pino is a peer dependency.
import { existsSync, readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";

/** The service's logger: LOG_LEVEL, `svc` on every line, and `authorization` plus each of `redact` hidden at the top level and one level down. */
export function serviceLog(name: string, redact: string[] = []) {
  return pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: name }, redact: ["authorization", ...redact].flatMap((k) => [k, `*.${k}`]) });
}

/** A setting or secret from NAME_FILE (a compose secret) or NAME, trimmed, read when asked (the board writes provided secrets while the service runs); "" when unset or unreadable. */
export function env(name: string): string {
  const file = process.env[`${name}_FILE`];
  try {
    return (file ? readFileSync(file, "utf8") : (process.env[name] ?? "")).trim();
  } catch {
    return "";
  }
}

/** A secret file's trimmed text; undefined when no file is named, it is missing, or it is empty. */
export const readSecretFile = (file: string | undefined): string | undefined => (file && existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined);

/** A JSON reply; never cached. */
export const json = (res: ServerResponse, status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));

/** The request's JSON body, undefined when empty. Over `maxBytes` it throws an error with `status: 413`; bad JSON throws a SyntaxError. */
export async function readJson(req: IncomingMessage, maxBytes = 1_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    if ((n += (c as Buffer).length) > maxBytes) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

/** Whether the request's bearer is `token`, compared in constant time; an empty token never matches. */
export function bearer(req: IncomingMessage, token: string): boolean {
  const a = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const b = Buffer.from(token);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
