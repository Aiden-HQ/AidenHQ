import { expect, test } from "bun:test";
import { toSlackMrkdwn } from "../src/mrkdwn.ts";

test("bold around inline code is one bold span, and the code inside is left as written", () => {
  expect(toSlackMrkdwn("**Verified: needs `Aiden-HQ/AidenHQ`.**")).toBe("*Verified: needs `Aiden-HQ/AidenHQ`.*");
  expect(toSlackMrkdwn("a `**b**` and **`c`**")).toBe("a `**b**` and *`c`*");
  expect(toSlackMrkdwn("`__x__` and __`y`__")).toBe("`__x__` and _`y`_");
});

test("inline code inside a link label or destination leaves no placeholder behind", () => {
  expect(toSlackMrkdwn("[Run `make`](https://example.com/a)", { labelled: true })).toBe("<https://example.com/a|Run `make`>");
  expect(toSlackMrkdwn("[Run `make`](https://example.com/a)")).toBe("Run `make` (<https://example.com/a>)");
  expect(toSlackMrkdwn("[x](https://example.com/`a`)")).not.toContain("\u0000");
});
