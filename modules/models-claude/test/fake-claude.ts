// A stand-in for `claude` in the claude box: the argv the adapter and sign-in run, played from a script keyed by the request.
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const firstLine = () => new Promise<string>((ok) => { const rl = createInterface({ input: process.stdin }); rl.once("line", (l) => { ok(l); rl.close(); }); rl.once("close", () => ok("")); });
const result = (o: Record<string, unknown>) => out({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0.0123, usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 7 }, ...o });

if (argv[1] === "auth" && argv[2] === "login") {
  const url = process.env.FAKE_LONG_URL === "1" ? `https://claude.ai/oauth/authorize?${"x".repeat(600)}` : "https://claude.ai/oauth/authorize?code=true&state=s1";
  process.stdout.write(`Opening browser to sign in…\nIf the browser didn't open, visit:\n\x1b]8;;${url}\x07${url}\x1b]8;;\x07\nPaste code here if prompted > `);
  const code = await firstLine();
  if (code === "GOODCODE#state") { process.stdout.write("Login successful.\n"); process.exit(0); }
  process.stdout.write("Couldn't log in: That code wasn't accepted.\n");
  process.exit(1);
} else if (argv[1] === "auth" && argv[2] === "status") {
  out({ loggedIn: true, authMethod: "claude.ai", email: "owner@example.com", subscriptionType: "max" });
} else {
  const line = await firstLine();
  const msg = JSON.parse(line || "{}");
  const blocks = (msg.message?.content ?? []) as { type: string; text?: string }[];
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const schema = argv.includes("--json-schema");
  out({ type: "system", subtype: "init" });
  out({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } });
  if (text.includes("LIMIT")) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1796083200 } });
    out({ type: "result", subtype: "success", is_error: true, result: "You've hit your session limit · resets 5pm" });
    process.exit(1);
  }
  const bad = text.includes("ALWAYSBAD") || (text.includes("REPAIRME") && !text.includes("wasn't valid"));
  if (!schema) {
    for (const d of ["O", "K"]) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: d } } });
    result({ result: "OK" });
  } else if (bad) {
    result({ structured_output: { tool_calls: "nope" } });
  } else if (text.includes("CALLTOOL")) {
    result({ structured_output: { tool_calls: [{ name: "tasks_list", arguments: { status: "open" } }] } });
  } else {
    // The final answer, split across fragments mid-escape; it names this process and how many images it got.
    const final = `pid:${process.pid} img:${blocks.filter((b) => b.type === "image").length} "q"\n`;
    const json = JSON.stringify({ tool_calls: [], final });
    for (let i = 0; i < json.length; i += 3) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: json.slice(i, i + 3) } } });
    result({ structured_output: { tool_calls: [], final } });
  }
}
