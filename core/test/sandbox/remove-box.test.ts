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

test("a container already gone counts as removed", async () => {
  const s = script([gone], []);
  expect((await removeBox("c", s.o)).exitCode).toBe(0);
  expect(s.calls).toEqual(["rm"]);
});

test("a removal Docker already has under way is waited for, not asked again", async () => {
  const s = script([pending], [ok, gone]);
  expect((await removeBox("c", s.o)).exitCode).toBe(0);
  expect(s.calls).toEqual(["rm", "container", "container"]);
});

test("a timed-out removal is waited for the same way, and counts when the container goes", async () => {
  const s = script([timeout], [ok, noObject]);
  expect((await removeBox("c", s.o)).exitCode).toBe(0);
  expect(s.calls).toEqual(["rm", "container", "container"]);
});

test("a removal that never finishes ends after its polls as a failure, never asking again", async () => {
  const s = script([pending], [ok]);
  const r = await removeBox("c", s.o);
  expect(r.exitCode).toBe(1);
  expect(s.calls).toEqual(["rm", "container", "container", "container"]);
});

test("another Docker error is a failure at once", async () => {
  const s = script([{ ...pending, stderr: "permission denied" }], []);
  expect((await removeBox("c", s.o)).exitCode).toBe(1);
  expect(s.calls).toEqual(["rm"]);
});
