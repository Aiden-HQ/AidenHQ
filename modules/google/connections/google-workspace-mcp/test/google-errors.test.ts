import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { SCOPES } from "../src/google.js";
import { redoFor } from "../src/google-errors.js";

const flow = readFileSync(new URL("../../../module.yaml", import.meta.url), "utf8");
const CLIENT = "987654-abc.apps.googleusercontent.com";

describe("the setup flow and the connection agree", () => {
  it("console_scopes in module.yaml equals SCOPES", () => {
    const listed = /console_scopes:\n((?:\s+- \S+\n)+)/.exec(flow)![1]!.trim().split("\n").map((l) => l.replace(/^\s*- /, ""));
    expect(listed).toEqual(SCOPES);
  });

  it("every step an error points to exists in the flow", () => {
    for (const code of ["access_denied", "org_internal", "invalid_grant", "redirect_uri_mismatch", "unauthorized_client", "invalid_client", "disabled_client"]) {
      expect(flow).toContain(`{#${redoFor(code, CLIENT)!.step}}`);
    }
  });
});

describe("Google's errors map to the step to redo", () => {
  it.each([
    ["access_denied", "audience", "/auth/audience?project=987654"],
    ["org_internal", "audience", "/auth/audience?project=987654"],
    ["redirect_uri_mismatch", "client", "/auth/clients?project=987654"],
    ["invalid_client", "client", "/auth/clients?project=987654"],
  ])("%s -> %s", (code, step, link) => {
    expect(redoFor(code, CLIENT)).toEqual({ step, link: `https://console.cloud.google.com${link}` });
  });

  it("opens the console without a project when the client ID has no number", () => {
    expect(redoFor("access_denied", "nonsense")?.link).toBe("https://console.cloud.google.com/auth/audience");
    expect(redoFor("admin_policy_enforced", CLIENT)).toBeUndefined();
  });
});
