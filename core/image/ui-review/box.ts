// The design module's job tools as the box asks them: POST <gateway>/v1/jobtools/module/design/<op> with the session's token
// (the launcher sets AIDENHQ_GATEWAY_URL and AIDENHQ_RUN_TOKEN). The kernel answers for this session's own task; a refusal
// carries its reason, printable characters only.
export const gatewayUrl = () => (process.env.AIDENHQ_GATEWAY_URL || "http://10.231.2.1:8200").replace(/\/$/, "");

export class BoxOpError extends Error {}

export async function boxOp(op: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  let r: Response;
  try {
    r = await fetch(`${gatewayUrl()}/v1/jobtools/module/design/${op}`, {
      method: "POST", headers: { authorization: `Bearer ${process.env.AIDENHQ_RUN_TOKEN ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw new BoxOpError(`the ${op} tool didn't answer`); }
  const got = await r.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!r.ok) {
    const e = got?.error, why = typeof e === "string" ? e : typeof (e as { message?: unknown })?.message === "string" ? String((e as { message: string }).message) : "";
    throw new BoxOpError(`the ${op} tool refused (${r.status})${why ? `: ${why.replace(/[^\x20-\x7e]/g, "").slice(0, 200)}` : ""}`);
  }
  if (!got || typeof got !== "object" || Array.isArray(got)) throw new BoxOpError(`the ${op} tool's answer isn't JSON`);
  return got;
}
