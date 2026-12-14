import { expect, test } from "bun:test";
import { renderWhatsapp } from "../src/format.js";

test("the kernel's signature footer shows its address, since WhatsApp has no link text", () => {
  expect(renderWhatsapp("Shipped.\n\nSent by Dara from [AidenHQ](https://aidenhq.ai)")).toBe("Shipped.\n\nSent by Dara from AidenHQ (https://aidenhq.ai)");
});
