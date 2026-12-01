import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SIGNATURE, endsSigned, signText } from "../src/signature.ts";

const SIG = "Sent by Aria from [AidenHQ](https://aidenhq.ai)";

test("a signature ends the text as its own unquoted closing paragraph, once", () => {
  assert.equal(signText(DEFAULT_SIGNATURE, "Aria", "Booked you for 8 pm."), `Booked you for 8 pm.\n\n${SIG}`);
  // Already its own closing paragraph: signed once, never twice.
  assert.equal(signText(DEFAULT_SIGNATURE, "Aria", `Hi\n\n${SIG}`), `Hi\n\n${SIG}`);
  assert.equal(signText(DEFAULT_SIGNATURE, "Aria", `Hi\n\n${SIG}\n`), `Hi\n\n${SIG}`);
  // The tail of a continued line is not a footer: it is signed.
  assert.equal(signText(DEFAULT_SIGNATURE, "Aria", `Hi ${SIG}`), `Hi ${SIG}\n\n${SIG}`);
});

test("a signature on a quoted line is someone else's: the text is signed, and an echo there never counts as signed", () => {
  // A reply that quotes an earlier signed message does not end with its own footer, so it gets one.
  const quoted = `Sure, see below.\n\n> Booked you for 8 pm.\n>\n> ${SIG}`;
  assert.equal(endsSigned(DEFAULT_SIGNATURE, quoted, ["Aria"]), false);
  assert.equal(signText(DEFAULT_SIGNATURE, "Aria", quoted), `${quoted}\n\n${SIG}`);
  // The same words quoted inline (no blockquote) are still the signature's own paragraph, so they count.
  assert.equal(endsSigned(DEFAULT_SIGNATURE, `Sure.\n\n> ${SIG}`, ["Aria"]), false);
  assert.equal(endsSigned(DEFAULT_SIGNATURE, `Booked.\n\n${SIG}`, ["Aria"]), true);
  // An echo arrives in the source's own markup (Slack's link form): still recognised.
  assert.equal(endsSigned(DEFAULT_SIGNATURE, "Booked. Sent by Aria from <https://aidenhq.ai|AidenHQ>", ["Aria"]), true);
  // An <blockquote> the signature sits inside is a quotation too.
  assert.equal(endsSigned(DEFAULT_SIGNATURE, `Sure.\n\n<blockquote>${SIG}</blockquote>`, ["Aria"]), false);
});
