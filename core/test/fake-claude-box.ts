import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

// The claude box as a process that reads its one stdin message and prints scripted stream-json lines (and stderr), then exits.
const PRINTER = `
const [lines, err, code] = JSON.parse(process.argv[1]);
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
  if (err) process.stderr.write(err);
  process.exit(code);
});
`;

export type BoxRun = { argv: string[]; env: Record<string, string> };

/** A `spawn` port whose n-th process prints `scripts[n]`. */
export function fakeBox(scripts: { lines: unknown[]; stderr?: string; code?: number }[]) {
  const runs: BoxRun[] = [];
  return {
    runs,
    spawn(argv: string[], env: Record<string, string>): ChildProcessWithoutNullStreams {
      runs.push({ argv, env });
      const s = scripts[runs.length - 1] ?? { lines: [], stderr: "no script", code: 1 };
      return spawn(process.execPath, ["-e", PRINTER, JSON.stringify([s.lines, s.stderr ?? "", s.code ?? 0])], { stdio: "pipe" });
    },
  };
}

export const success = (o: { result?: string; structured?: unknown; cost?: number }) => [
  { type: "assistant", message: { model: "claude-sonnet" } },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: o.result ?? "",
    ...(o.structured === undefined ? {} : { structured_output: o.structured }),
    total_cost_usd: o.cost ?? 0.01,
    usage: { input_tokens: 50, cache_read_input_tokens: 10, output_tokens: 5 },
  },
];
