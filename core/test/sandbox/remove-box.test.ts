import { expect, test } from "bun:test";
import { removeBox, type Result } from "../../launcher/docker.ts";

const ok: Result = { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
const gone: Result = { exitCode: 1, timedOut: false, stdout: "", stderr: "Error response from daemon: No such container: c" };
const noObject: Result = { exitCode: 1, timedOut: false, stdout: "", stderr: "Error: No such object: c" };
const pending: Result = { exitCode: 1, timedOut: false, stdout: "", stderr: "Error response from daemon: removal of container c is already in progress" };
const timeout: Result = { exitCode: null, timedOut: true, stdout: "", stderr: "" };

// A scripted Docker: each `rm` and `inspect` answers the next of its list (the last one repeats).
function script(rm: Result[], inspect: Result[]) {
  const calls: string[] = [];
  const next = (l: Result[], n: number) => l[Math.min(n, l.length - 1)] ?? ok;
  let r = 0;
  let i = 0;
  const run = async (args: string[]) => (calls.push(args[0] ?? ""), args[0] === "rm" ? next(rm, r++) : next(inspect, i++));
  return { calls, o: { run, wait: async () => undefined } };
}

// (title, what `rm` answers, what each `inspect` answers, exit code, the Docker calls made)
const cases: [string, Result[], Result[], number, string[]][] = [
  ["a container already gone counts as removed", [gone], [], 0, ["rm"]],
  ["a removal Docker already has under way is waited for, not asked again", [pending], [ok, gone], 0, ["rm", "container", "container"]],
  ["a timed-out removal is waited for the same way, and counts when the container goes", [timeout], [ok, noObject], 0, ["rm", "container", "container"]],
  ["a removal that never finishes ends after its polls as a failure, never asking again", [pending], [ok], 1, ["rm", "container", "container", "container"]],
  ["another Docker error is a failure at once", [{ ...pending, stderr: "permission denied" }], [], 1, ["rm"]],
];
test.each(cases)("%s", async (_title, rm, inspect, exitCode, calls) => {
  const s = script(rm, inspect);
  expect((await removeBox("c", s.o)).exitCode).toBe(exitCode);
  expect(s.calls).toEqual(calls);
});
