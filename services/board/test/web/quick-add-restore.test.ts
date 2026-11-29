// A quick-add that failed restores its title only while the board's draft is still empty: checked and restored in one updater,
// so a title typed after the submit (the column unmounted and came back) is never overwritten by the old column's stale copy.
import { afterEach, describe, expect, it } from "bun:test";
import { restoreFailedAdd } from "../../web/src/App";

afterEach(() => undefined);

describe("quick-add restore", () => {
  it("restores the failed title into an empty draft", async () => {
    let draft = "";
    const ok = await restoreFailedAdd(async () => false, "old title", () => draft, (f) => void (draft = f(draft)));
    expect(ok).toBe(false);
    expect(draft).toBe("old title");
  });

  it("never overwrites a title typed since the failed submit", async () => {
    // The column unmounted with "" and came back; the board's draft now says "new title", typed meanwhile.
    let draft = "new title";
    let stale = "";
    const ok = await restoreFailedAdd(async () => false, "old title", () => stale, (f) => void (draft = f(draft)));
    expect(ok).toBe(false);
    expect(draft).toBe("new title");
    stale = "new title";
    await restoreFailedAdd(async () => false, "old title", () => stale, (f) => void (draft = f(draft)));
    expect(draft).toBe("new title");
  });

  it("leaves the draft alone when the add succeeds", async () => {
    let draft = "";
    await restoreFailedAdd(async () => true, "a task", () => draft, (f) => void (draft = f(draft)));
    expect(draft).toBe("");
  });
});
