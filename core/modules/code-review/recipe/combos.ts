// The review gate's reviews for a change, asked from an agent run's computer (self-review.ts).
// The reviews the gate runs on a change, asked of code review as this run: its tool over the box's one MCP (`$gateway/mcp`, the sandbox token,
// answered as the attempt that holds the task now: 503 between attempts). The answer is fenced; `undefined` when code review isn't this run's tool.
export async function combosOf(gateway: string, token: string, args: unknown): Promise<string | undefined> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "code_review__code_review_combos", arguments: args } });
  let res: Response | undefined;
  for (let i = 0; i < 10; i++) {
    res = await fetch(`${gateway.replace(/\/$/, "")}/mcp`, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body, signal: AbortSignal.timeout(90_000) });
    if (res.status !== 503) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!res?.ok) throw new Error(`the kernel answered ${res?.status} to the review gate's combos`);
  const raw = await res.text();
  // The server answers JSON, or one SSE event holding it.
  // as: parsed JSON read as its declared shape; its fields are used through defaults and checks
  const json = JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("") : raw) as { error?: { message?: unknown }; result?: { isError?: boolean; content?: { type?: string; text?: unknown }[] } };
  if (json.error) throw new Error(`the review gate's combos failed: ${String(json.error.message ?? "").slice(0, 200)}`);
  const text = (json.result?.content ?? []).filter((c) => c.type === "text").map((c) => String(c.text ?? "")).join("\n");
  // A tool this run isn't offered (no grant, or no code review module) is "unknown_tool": code review isn't connected here.
  if (json.result?.isError) { if (/unknown_tool/.test(text)) return undefined; throw new Error(`the review gate's combos failed: ${text.slice(0, 200)}`); }
  return text;
}
