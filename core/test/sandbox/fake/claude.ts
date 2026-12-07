// A stand-in `claude` for the claude box tests. `-p` answers its one stdin line with a stream-json result whose text says
// what it was run with (its argv, the environment the launcher sets, the stdin it got); `auth login` prints an address and
// takes the code GOODCODE12; `auth status` says who is signed in; `auth logout` signs out.
const argv = process.argv.slice(2);
const input = async () => {
  let s = "";
  for await (const c of process.stdin) s += c;
  return s;
};

if (argv[0] === "-p") {
  const stdin = await input();
  // A quiet call: it never answers (the cancel test ends it).
  if (stdin.includes("WAIT")) await new Promise(() => setInterval(() => undefined, 1000));
  const said = JSON.stringify({ argv, stdin, max: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null, attachments: process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS ?? null, home: process.env.CLAUDE_CONFIG_DIR ?? null });
  for (const l of [
    { type: "assistant", message: { model: "claude-fake" } },
    { type: "result", subtype: "success", is_error: false, result: said, total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 1 } },
  ]) process.stdout.write(`${JSON.stringify(l)}\n`);
} else if (argv[0] === "auth" && argv[1] === "login") {
  process.stdout.write("Open https://claude.ai/oauth/authorize?code=true to sign in\nPaste code here if prompted > ");
  const code = (await input()).trim();
  if (code !== "GOODCODE12") {
    process.stderr.write("Invalid code\n");
    process.exit(1);
  }
} else if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "me@x.test", subscriptionType: "max" })}\n`);
} else if (argv[0] !== "auth" || argv[1] !== "logout") {
  process.stderr.write(`unknown: ${argv.join(" ")}\n`);
  process.exit(2);
}
