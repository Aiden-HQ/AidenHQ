import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

// app_page_canary's feedback form discovery (ported with legacy apps-mcp's canary tests), run on the very snapshot outline the
// browser reads, from the same source file the renderer is built from (apps-canary.test.ts checks the built program parses).
const CANARY_DISCOVERY = readFileSync(new URL("../../src/apps/canary/discovery.cjs", import.meta.url), "utf8");

describe("app_page_canary's renderer", () => {
  // The discovery rules run here on the very snapshot outline the canary reads, so the dialog shape that broke the live run is
  // covered without Chrome: the same source string is what the renderer executes.
  describe("feedback form discovery", () => {
    const api = () => new Function(CANARY_DISCOVERY + "; return { canaryTree, canaryField, canaryEntries, canaryFindField, canarySubmit };")() as {
      canaryTree: (text: string, refs?: Record<string, { role: string; name: string }>) => { role: string; name: string; ref: string }[];
      canaryField: (nodes: unknown[]) => { role: string; name: string; ref: string } | null;
      canaryEntries: (nodes: unknown[]) => { role: string; name: string; ref: string }[];
      canaryFindField: (snap: () => Promise<{ tree: unknown[] }>, click: (entry: { role: string; name: string; ref: string }) => Promise<boolean | void>, back?: () => Promise<void>) => Promise<{ role: string; name: string; ref: string } | null>;
      canarySubmit: (controls: unknown[], inForm: boolean) => { tag: string; type: string; word: string } | null;
    };
    // The page as roadmap-keeper's /?intake=feedback renders it: a banner button, the page's own display-name box,
    // and the feedback dialog the button opens.
    const LANDING = `
- banner
  - generic
    - button "Add item" [ref=e7]
    - button "Provide feedback" [ref=e8]
- main
  - heading "Roadmap" [level=1, ref=e5]
  - textbox "Display name" [ref=e6]`;
    const DIALOG = `
- dialog "Provide feedback"
  - heading "Provide feedback" [level=2, ref=e9]
  - paragraph
    - StaticText "Tell us what should change on the roadmap. Feedback about the page or the data goes to Roadmap Keeper."
  - form
    - LabelText
      - StaticText "What should change?"
    - textbox "What should change?" [required, ref=e10]
    - button "Cancel" [ref=e11]
    - button "Send feedback" [ref=e12]
  - button "Close" [ref=e13]`;

    it("follows the page's own 'Provide feedback' button to open the dialog before choosing a field", async () => {
      const { canaryTree, canaryField, canaryEntries, canaryFindField } = api();
      const landing = canaryTree(LANDING);
      // Nothing on the landing page is a feedback field, and the walk's entry is the button, not the display-name box.
      expect(canaryField(landing)).toBeNull();
      expect(canaryEntries(landing)[0]).toMatchObject({ role: "button", name: "Provide feedback", ref: "e8" });
      const clicks: string[] = [];
      let shown = LANDING;
      const field = await canaryFindField(async () => ({ tree: canaryTree(shown) }), async (entry) => {
        clicks.push(entry.name);
        shown = LANDING + DIALOG;
      });
      expect(clicks).toEqual(["Provide feedback"]);
      expect(field).toMatchObject({ role: "textbox", name: "What should change?", ref: "e10" });
    });

    it("only follows a button that says it opens the form, never a feedback listing's write control", async () => {
      const { canaryTree, canaryFindField } = api();
      // A member-visible listing: "Withdraw feedback" and "Resolve feedback" would change real records under the test identity.
      // Only "Provide feedback" is an opener, so it is the one clicked.
      const listing = `
- heading "Feedback for this page" [level=2, ref=e1]
- listitem
  - text "Wording is unclear"
  - button "Withdraw feedback" [ref=e2]
  - button "Resolve feedback" [ref=e3]
- button "Provide feedback" [ref=e4]`;
      const clicks: string[] = [];
      let shown = listing;
      const field = await canaryFindField(async () => ({ tree: canaryTree(shown) }), async (entry) => {
        clicks.push(entry.name);
        shown = listing + DIALOG;
      });
      expect(clicks).toEqual(["Provide feedback"]);
      expect(field).toMatchObject({ name: "What should change?", ref: "e10" });
    });

    it("reports 'no feedback field on the page' and submits nothing when no feedback form opens", async () => {
      const { canaryTree, canaryField, canaryFindField } = api();
      const profile = canaryTree(`
- main
  - heading "Profile" [level=1, ref=e1]
  - textbox "Display name" [ref=e2]
  - button "Save" [ref=e3]`);
      expect(canaryField(profile)).toBeNull();
      expect(await canaryFindField(async () => ({ tree: profile }), async () => { throw new Error("clicked a control that is not a feedback entry"); })).toBeNull();
    });

    it("does not take a send-named control for the entry point, nor a feedback-named button that destroys data", () => {
      const { canaryTree, canaryEntries } = api();
      // Only the submit is on the page: clicking it would send nothing, so there is no entry to follow.
      expect(canaryEntries(canaryTree(`
- form
  - textbox "What should change?" [ref=e1]
  - button "Send feedback" [ref=e2]`))).toEqual([]);
      // A feedback listing's write controls are feedback-named too, and clicking one would change a real record. Only a
      // control that says it opens the form is an entry; the destructive and state-changing ones never are.
      const listing = canaryTree(`
- listitem
  - text "Looks good"
  - button "Withdraw feedback" [ref=e1]
  - button "Resolve feedback" [ref=e2]
  - button "Upvote feedback" [ref=e3]
  - button "Delete feedback" [ref=e4]
  - button "Feedback history" [ref=e5]
  - button "Provide feedback" [ref=e6]`);
      expect(canaryEntries(listing).map((e) => e.name)).toEqual(["Provide feedback"]);
      expect(canaryEntries(listing)[0]).toMatchObject({ role: "button", name: "Provide feedback", ref: "e6" });
    });

    it("never submits a control from a dialog nested inside the field's dialog", () => {
      const { canarySubmit } = api();
      // The field's dialog has a "Send feedback"; a nested confirmation dialog has one too. Only the outer one sends it.
      expect(canarySubmit([
        { tag: "BUTTON", type: "button", text: "Cancel", nested: false },
        { tag: "BUTTON", type: "button", text: "Send feedback", nested: true },
      ], false)).toBeNull();
      expect(canarySubmit([
        { tag: "BUTTON", type: "button", text: "Send feedback", nested: true },
        { tag: "BUTTON", type: "button", text: "Send feedback", nested: false },
      ], false)).toMatchObject({ word: "Send feedback" });
    });
  });
});
