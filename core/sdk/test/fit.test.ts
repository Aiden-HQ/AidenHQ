import { expect, test } from "bun:test";
import { fitPage } from "../src/fit.ts";

const render = (rows: string[]) => rows.join("");

test("fitPage shows the longest prefix that fits and names the first item left out", async () => {
  expect(await fitPage(["aa", "bb", "cc"], render, 4)).toEqual({ shown: ["aa", "bb"], next: "cc" });
  expect(await fitPage(["aa", "bb"], render, 4)).toEqual({ shown: ["aa", "bb"] });
  expect(await fitPage([], render, 4)).toEqual({ shown: [] });
});

test("fitPage shows the first item even when it alone is over the budget", async () => {
  expect(await fitPage(["aaaaaaaa", "b"], render, 3)).toEqual({ shown: ["aaaaaaaa"], next: "b" });
});

test("fitPage reads a loaded-as-needed source no further than the first item that does not fit", async () => {
  const read: string[] = [];
  async function* rows() {
    for (const r of ["aa", "bb", "cc", "dd"]) {
      read.push(r);
      yield r;
    }
  }
  expect(await fitPage(rows(), render, 4)).toEqual({ shown: ["aa", "bb"], next: "cc" });
  expect(read).toEqual(["aa", "bb", "cc"]);
});
