import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../src/store.js";

describe("store", () => {
  it("opens a database written before the SDK move and reads every row in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "apps-store-"));
    const file = join(dir, "apps.sqlite");
    copyFileSync(fileURLToPath(new URL("fixtures/apps-mcp-before-sdk.db", import.meta.url)), file);
    const s = openStore(file);
    const a = "a".repeat(40), b = "b".repeat(40);
    expect(s.deploysOf("notes", a)).toMatchObject([{ status: "healthy", disqualified: 1, by: "reconcile", detail: "answered without sign-in" }]);
    expect(s.lastDeploy("notes")).toMatchObject({ sha: b, detail: "ok", disqualified: null });
    expect(s.running("notes")).toBe(b);
    expect(s.withheld("blog")).toBe("teardown failed");
    expect(s.previews()).toEqual([{ name: "notes-pr-4", app: "notes", pr: 4, port: 39100, sha: a, status: "failed", at: 1, comment_id: 104, reason: "its build failed: exit 1" }]);
    expect(s.openIncident("notes")).toMatchObject({ kind: "down", closed_at: null });
    // New writes bind: an optional field left out becomes NULL, and the deploy id comes back as a number.
    const id = s.addDeploy({ app: "notes", sha: a, images_json: "[]", by: "x", at: 9, status: "healthy", detail: "" });
    expect(typeof id).toBe("number");
    s.putPreview({ name: "notes-pr-4", app: "notes", pr: 4, port: 39100, sha: b, status: "healthy", at: 2, comment_id: undefined as unknown as null, reason: undefined as unknown as null });
    expect(s.previews()[0]).toMatchObject({ sha: b, comment_id: null, reason: null });
    expect(s.unwithhold("blog")).toBe(true);
    expect(s.unwithhold("blog")).toBe(false);
  });
});
