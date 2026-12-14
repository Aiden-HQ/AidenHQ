import { expect, test } from "bun:test";
import { ownWords } from "../src/mail-map.ts";

const html = (h: string) => ({ mimeType: "text/html", body: { data: Buffer.from(h).toString("base64url") } });

test("an HTML reply keeps its new words above and below a quoted block, never the quote itself", () => {
  expect(ownWords(html("<blockquote>Earlier question</blockquote><p>Tuesday is confirmed</p>"))).toBe("Tuesday is confirmed");
  expect(ownWords(html("<p>Yes.</p><div>On Mon, Dana wrote:</div><blockquote type=cite><blockquote>older</blockquote>Can we meet?</blockquote><p>Tuesday works</p>"))).toBe("Yes.\nTuesday works");
  expect(ownWords(html('<p>Sure</p><div class="gmail_quote"><div class="gmail_attr">On Mon, Dana wrote:<br></div><blockquote>Can we meet?<div>x</div></blockquote></div><p>After</p>'))).toBe("Sure\n\nAfter");
});

test("a line of the sender's own above a quote is kept; only an attribution goes", () => {
  expect(ownWords(html("<p>My answer is no:</p><blockquote>Can we meet?</blockquote><p>Sorry</p>"))).toBe("My answer is no:\n\nSorry");
});

test("an Outlook-style quote with no wrapper still cuts everything after it, and plain text is unchanged", () => {
  expect(ownWords(html('<p>Thanks</p><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Dana</div><p>quoted body</p>'))).toBe("Thanks");
  expect(ownWords({ mimeType: "text/plain", body: { data: Buffer.from("Thanks\n> quoted\n").toString("base64url") } })).toBe("Thanks");
});
