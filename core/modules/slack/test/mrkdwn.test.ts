import { expect, test } from "bun:test";
import { toSlackMrkdwn } from "../src/mrkdwn.ts";

test("bold around inline code is one bold span, and the code inside is left as written", () => {
  expect(toSlackMrkdwn("**Verified: needs `Aiden-HQ/AidenHQ`.**")).toBe("*Verified: needs `Aiden-HQ/AidenHQ`.*");
  expect(toSlackMrkdwn("a `**b**` and **`c`**")).toBe("a `**b**` and *`c`*");
  expect(toSlackMrkdwn("`__x__` and __`y`__")).toBe("`__x__` and _`y`_");
});
