// Call Aiden's connections as the app (`calls:` in its registry entry: connection -> tools). The platform mounts the app's own
// credential at /run/secrets/AIDENHQ_APP_TOKEN and sets AIDENHQ_TOOLS_URL; the app holds no vendor credential. A read answers at
// once. A write goes through the same gates as an agent's: it runs now, or waits for its review and answers
// `{ pending: true, record }`; read its outcome later with `status(record)`. Every write carries an idempotency key: retrying
// with the same key never runs it twice, it answers that write's record. Record which person clicked in your own database: the
// kernel sees only the app.
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

export type Pending = { pending: true; record: string }
/** A retry under a key whose write already finished: never run again; its record's status, not the tool's answer. */
export type Repeat = { repeat: true; status: Status }
/** done: it ran; failed: it ran and failed, or never ran; unknown: it may have run and its answer was lost (never retry it blindly); refused: rejected or cancelled. */
export type Status = { id: string; state: "pending" | "done" | "failed" | "unknown" | "refused"; text?: string }

const base = () => (process.env.AIDENHQ_TOOLS_URL ?? "").replace(/\/$/, "")
// Read on every call: a redeploy rotates it in place.
const token = () => readFileSync(process.env.AIDENHQ_APP_TOKEN_FILE ?? "/run/secrets/AIDENHQ_APP_TOKEN", "utf8").trim()

async function kernel(path: string, init: RequestInit = {}): Promise<Response> {
  if (!base()) throw new Error("AIDENHQ_TOOLS_URL is unset: this app declares no calls")
  return fetch(`${base()}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(330_000) })
}

/** One tool call as the app: its result (the tool's JSON-RPC `result`), `{ pending, record }` for a write that waits, or `{ repeat, status }` for a retry of a finished one. */
export async function call<T = unknown>(connection: string, tool: string, args: Record<string, unknown> = {}, { idempotencyKey = randomUUID() }: { idempotencyKey?: string } = {}): Promise<T | Pending | Repeat> {
  const res = await kernel(`/c/${encodeURIComponent(connection)}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, _meta: { idempotency_key: idempotencyKey } } }),
  })
  const pending = res.headers.get("x-aidenhq-pending")
  const record = res.headers.get("x-aidenhq-record")
  const text = await res.text()
  if (pending) return { pending: true, record: pending }
  let body: { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } }
  try {
    const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? ""
    body = JSON.parse(line)
  } catch {
    throw new Error(`${connection}.${tool}: ${res.status} ${text.slice(0, 300)}${record ? ` (record ${record}: read status() for its outcome)` : ""}`)
  }
  if (res.headers.get("x-aidenhq-repeat")) return { repeat: true, status: JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Status }
  if (!res.ok && !body.error) throw new Error(`${connection}.${tool}: ${res.status} ${text.slice(0, 300)}${record ? ` (record ${record})` : ""}`)
  if (!body.error && body.result === undefined) throw new Error(`${connection}.${tool}: the answer has no result`)
  if (body.error || body.result?.isError) throw new Error(`${connection}.${tool}: ${body.error?.message ?? body.result?.content?.map((c) => c.text).join("\n") ?? "failed"}${record ? ` (record ${record})` : ""}`)
  return body.result as T
}

/** A write's outcome by its record id (from `{ pending, record }`, or the record an error names). */
export async function status(record: string): Promise<Status> {
  const res = await kernel(`/records/${encodeURIComponent(record)}`)
  if (!res.ok) throw new Error(`status ${record}: ${res.status} ${(await res.text()).slice(0, 300)}`)
  return (await res.json()) as Status
}
