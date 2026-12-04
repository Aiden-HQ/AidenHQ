// The Save bar's bookkeeping (web/src/ModuleView.tsx `proposalFrom`): which tool answer becomes the proposal shown outside the
// page's frame, and when a failed call clears it so the bar never holds values the draft on screen has left behind.
import { expect, test } from "bun:test";
import { proposalFrom } from "../../web/src/ModuleView";

const change = [{ kind: "setting", key: "aria_working_hours", value: { mon: "07:00-15:00" } }];
const fresh = () => ({ answered: 0, proposedBy: new Set<string>() });

test("the newest answering call becomes the bar, whatever order the replies come in", () => {
  const s = fresh();
  expect(proposalFrom(s, { seq: 1, tool: "aria_configure", ok: true, changes: change })).toEqual({ answered: 1, learned: "aria_configure", proposal: { changes: change } });
  // A reply for an older call, landing late, changes nothing.
  expect(proposalFrom({ answered: 2, proposedBy: new Set(["aria_configure"]) }, { seq: 1, tool: "aria_configure", ok: true, changes: [] })).toBeUndefined();
});

test("an explicit empty proposal clears the bar", () => {
  expect(proposalFrom({ answered: 1, proposedBy: new Set(["aria_configure"]) }, { seq: 2, tool: "aria_configure", ok: true, changes: [] })).toEqual({ answered: 2, learned: "aria_configure", proposal: null });
});

test("a newer failed call from the proposing tool clears the bar, keeping the draft off the old values", () => {
  // A valid edit proposed Monday's hours; the next edit's call fails (the service is restarting). Saving the old proposal would
  // apply values the page no longer shows, so the bar is cleared and the owner's draft stays on screen.
  expect(proposalFrom({ answered: 1, proposedBy: new Set(["aria_configure"]) }, { seq: 2, tool: "aria_configure", ok: false })).toEqual({ answered: 2, proposal: null });
});

test("a failed call from a tool that never proposed leaves the bar alone", () => {
  // A failed read must not throw away the edit the owner is about to save.
  expect(proposalFrom({ answered: 1, proposedBy: new Set(["aria_configure"]) }, { seq: 2, tool: "aria_config", ok: false })).toBeUndefined();
  // And a failure older than the bar's answer is stale like any other.
  expect(proposalFrom({ answered: 3, proposedBy: new Set(["aria_configure"]) }, { seq: 2, tool: "aria_configure", ok: false })).toBeUndefined();
});

test("a successful answer with no settings_change (a read) leaves the bar as it is", () => {
  expect(proposalFrom({ answered: 1, proposedBy: new Set(["aria_configure"]) }, { seq: 2, tool: "aria_config", ok: true })).toBeUndefined();
});
