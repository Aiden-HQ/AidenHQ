import { expect, test } from "bun:test";
import { instanceDetailsIn, noInstanceDetails, withoutInstanceDetails } from "../src/index.ts";

test("hosts, home paths and addresses are found, ordinary text and versions are not", () => {
  expect(instanceDetailsIn("on box.tail1.ts.net, /home/ann/x.ts, C:\\Users\\ann\\a, 10.1.2.3 and fd12::34").sort()).toEqual(["/home/ann/x.ts", "10.1.2.3", "C:\\Users\\ann\\a", "box.tail1.ts.net", "fd12::34"]);
  expect(instanceDetailsIn("v1.2.3.4 on 127.0.0.1, DB::Feed, ::1 and a/home dir")).toEqual([]);
});

test("removed whole, even when removing one exposes another; refused when left", () => {
  expect(withoutInstanceDetails("see /Users/ann/a.ts and host.ts.net")).toBe("see [x] and [x]");
  const refuse = (why: string): never => {
    throw new Error(why);
  };
  expect(() => noInstanceDetails("at 10.0.0.9", "review", refuse)).toThrow("instance details in a GitHub review: 10.0.0.9");
  expect(noInstanceDetails("clean", "review", refuse)).toBe("clean");
  // A host that Markdown or HTML formatting splits in the source still shows whole on GitHub.
  expect(() => noInstanceDetails("on box.<b>tail1</b>.ts.net", "review", refuse)).toThrow("box.tail1.ts.net");
});

test("a bracketed IPv6 address, a home path with a space and a non-ASCII name are whole spans; only the matched span is replaced", () => {
  expect(withoutInstanceDetails("error at [fdab::abcd]:443")).toBe("error at [[x]]:443");
  expect(withoutInstanceDetails("C:\\Users\\Jane Doe\\app failed and /home/josé/x.ts")).toBe("[x] failed and [x]");
  expect(withoutInstanceDetails("host 10.0.0.9 runs v110.0.0.90.1 and 10.0.0.9")).toBe("host [x] runs v110.0.0.90.1 and [x]");
});
