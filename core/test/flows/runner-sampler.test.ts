import { expect, test } from "bun:test";
import { bestOf, parseTop } from "../../image/runner/sampler.ts";

const PS = `  PID  PGID   RSS COMMAND
 4242  4242 3145728 node /workspace/repo/build.js --token sk-ant-oat01-abcdef
   17    17   90000 bun test
    1     1    1000 /sbin/docker-init -- sh
    9     9     500 sleep 5
`;

test("the sample reads the top rows by memory, with the header dropped and a token blanked", () => {
  const top = parseTop(PS);
  expect(top.map((p) => p.rss)).toEqual([3145728, 90000, 1000]);
  expect(top[0]!.row).toBe("4242  4242 3145728 node /workspace/repo/build.js --token REDACTED");
});

test("secrets passed on a command line never reach the sample", () => {
  const [p] = parseTop("5 5 100 deploy --password hunter2 API_KEY=abc123 --api-key=zzz");
  expect(p!.row).not.toMatch(/hunter2|abc123|zzz/);
});

test("the recorded sample is the one with the largest top process, so a tick after the kill can't hide the allocator", () => {
  const big = parseTop(PS);
  const small = parseTop(" 1 1 10 init\n 2 2 5 sleep");
  expect(bestOf([big, small, small])[0]).toContain("3145728");
  expect(bestOf([])).toEqual([]);
});
