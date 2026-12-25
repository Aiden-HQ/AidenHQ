import { describe, expect, test } from "bun:test";
import { endsSigned, SIGN_AS, signatureAs, signedFieldsIn, withField } from "../src/index.ts";

const SIG = "Sent by Aria from AidenHQ";

test("a message is signed only when the signature is its own closing paragraph, unquoted", () => {
  expect(endsSigned(SIG, `Hello\n\n${SIG}`)).toBe(true);
  expect(endsSigned(SIG, `${SIG}\n`)).toBe(true);
  expect(endsSigned(SIG, `Hello ${SIG}`)).toBe(false);
  expect(endsSigned(SIG, `Hello\n\n> ${SIG}`)).toBe(false);
  expect(endsSigned(SIG, `<blockquote>Hello\n\n${SIG}`)).toBe(false);
  expect(endsSigned(SIG, "Hello")).toBe(false);
  expect(endsSigned("", "Hello")).toBe(false);
});

describe("signed fields over lists", () => {
  const args = { body: "b", comments: [{ path: "a", body: "x" }, { path: "c", body: "y" }] };
  test("a `[]` path names each list item; a missing list names none", () => {
    expect(signedFieldsIn(args, "body,comments[].body")).toEqual(["body", "comments.0.body", "comments.1.body"]);
    expect(signedFieldsIn({ body: "b" }, "body,comments[].body")).toEqual(["body"]);
  });
  test("withField sets one item and copies only what is on the path", () => {
    const out = withField(args, "comments.1.body", "Y");
    expect(out.comments).toEqual([{ path: "a", body: "x" }, { path: "c", body: "Y" }]);
    expect(args.comments[1]?.body).toBe("y");
    expect(out.comments).not.toBe(args.comments);
  });
});

describe("a signature in a channel's own text format", () => {
  const SIG = "Sent by Dara from [AidenHQ](https://aidenhq.ai)";
  test("markdown is the template as written; Slack's mrkdwn is <url|label>; plain text is label (url)", () => {
    expect(signatureAs(SIG, "markdown")).toBe(SIG);
    expect(signatureAs(SIG, "mrkdwn")).toBe("Sent by Dara from <https://aidenhq.ai|AidenHQ>");
    expect(signatureAs(SIG, "plain")).toBe("Sent by Dara from AidenHQ (https://aidenhq.ai)");
  });
  test("a template with no link, or a label that is its address, reads the same in every format", () => {
    for (const as of SIGN_AS) expect(signatureAs("Sent by Dara", as)).toBe("Sent by Dara");
    expect(signatureAs("via [https://a.b](https://a.b)", "plain")).toBe("via https://a.b");
  });
  test("a label keeps its visible characters, escaped so it cannot break out of Slack's link", () => {
    expect(signatureAs("[Support <EMEA> & co](https://a.b)", "mrkdwn")).toBe("<https://a.b|Support &lt;EMEA&gt; &amp; co>");
  });
  test("an address with balanced parentheses is one link", () => {
    expect(signatureAs("[Docs](https://a.b/Guide_(SDK))", "mrkdwn")).toBe("<https://a.b/Guide_(SDK)|Docs>");
  });
});
