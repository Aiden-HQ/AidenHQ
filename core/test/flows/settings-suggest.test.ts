import { expect, test } from "bun:test";
import { suggestAddress } from "../../src/settings/index.ts";

const PATTERN = "^https://[a-z0-9-]+\\.lightdash\\.cloud/api/v1/mcp/?$";
const T = "https://{company}.lightdash.cloud/api/v1/mcp";

test("an address is guessed from a company's email domain, never a free mail one, and only when it fits the setting's pattern", () => {
  expect(suggestAddress(T, PATTERN, "dana@acme.com")).toBe("https://acme.lightdash.cloud/api/v1/mcp");
  expect(suggestAddress(T, PATTERN, "DANA@Acme-Labs.co.uk")).toBe("https://acme-labs.lightdash.cloud/api/v1/mcp");
  expect(suggestAddress(T, PATTERN, "dana@gmail.com")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@yahoo.co.uk")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@proton.me")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@localhost")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@-bad-.com")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, undefined)).toBeUndefined();
  expect(suggestAddress(undefined, PATTERN, "dana@acme.com")).toBeUndefined();
  // A guess the setting would refuse is not offered.
  expect(suggestAddress("https://{company}.example.org", PATTERN, "dana@acme.com")).toBeUndefined();
  expect(suggestAddress(T, undefined, "dana@acme.com")).toBe("https://acme.lightdash.cloud/api/v1/mcp");
});
