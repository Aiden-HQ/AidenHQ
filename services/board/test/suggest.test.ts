// Connect's address prefill (module.yaml `setup.suggest`): {company} from the signed-in email's domain, only where it names a company and fits the field.
import { describe, expect, it } from "bun:test";
import { suggestAddress } from "../src/suggest.js";

const LIGHTDASH = "^https://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.lightdash\\.cloud/api/v1/mcp/?$";
const TEMPLATE = "https://{company}.lightdash.cloud/api/v1/mcp";

describe("suggestAddress", () => {
  it("fills {company} with the first label of the email's domain", () => {
    expect(suggestAddress(TEMPLATE, LIGHTDASH, "sam@acme.example")).toBe("https://acme.lightdash.cloud/api/v1/mcp");
    expect(suggestAddress("https://{company}-be.glean.com/mcp/default", "^https://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.glean\\.com/mcp(/[A-Za-z0-9_-]+)?/?$", "Sam@Acme.Example")).toBe("https://acme-be.glean.com/mcp/default");
  });
  it("guesses nothing from a free mail domain, no email or no template", () => {
    for (const email of ["sam@gmail.com", "sam@outlook.com", "sam@icloud.com", "sam@yahoo.co.uk", "sam@hotmail.co.uk", "sam@gmx.de", undefined, "not-an-email"]) expect(suggestAddress(TEMPLATE, LIGHTDASH, email)).toBeUndefined();
    expect(suggestAddress(undefined, LIGHTDASH, "sam@acme.example")).toBeUndefined();
  });
  it("guesses nothing that fails the field's pattern", () => {
    expect(suggestAddress("https://{company}.atlassian.net", "^https://[a-z0-9-]+\\.atlassian\\.net/?$", "sam@acme_corp.example")).toBeUndefined();
    expect(suggestAddress(TEMPLATE, "^https://fixed\\.lightdash\\.cloud/api/v1/mcp$", "sam@acme.example")).toBeUndefined();
  });
});
