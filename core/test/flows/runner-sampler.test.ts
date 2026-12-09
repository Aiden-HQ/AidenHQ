import { expect, test } from "bun:test";
import { bestOf, parseTop } from "../../image/runner/sampler.ts";

const PS = `  PID  PGID   RSS COMMAND
 4242  4242 3145728 node
   17    17   90000 bun
    1     1    1000 docker-init
    9     9     500 sleep
`;

test("the sample reads the top rows by memory, with the header dropped", () => {
  const top = parseTop(PS);
  expect(top.map((p) => p.rss)).toEqual([3145728, 90000, 1000]);
  expect(top[0]!.row).toBe("4242  4242 3145728 node");
});

test("a row is cut on a character boundary, so the sample is always well-formed text", () => {
  const [p] = parseTop(`5 5 100 ${"😀".repeat(400)}`);
  expect(p!.row).toMatch(/^[^\ud800-\udfff]*$/u);
});

test("the recorded sample is the one with the largest top process, so a tick after the kill can't hide the allocator", () => {
  const big = parseTop(PS);
  const small = parseTop(" 1 1 10 init\n 2 2 5 sleep");
  expect(bestOf([big, small, small])[0]).toContain("3145728");
  expect(bestOf([])).toEqual([]);
});
