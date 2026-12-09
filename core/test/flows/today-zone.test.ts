import { expect, test } from "bun:test";
import { inZone } from "../../src/runtime/today.ts";

// Home's Today card: every start in the one zone it names, whatever offset the calendar's source wrote.
test("an event start is rendered in the owner's zone; an all-day date stays a date", () => {
  expect(inZone("2026-12-09T09:30:00-05:00", "Asia/Dubai")).toBe("2026-12-09T18:30:00+04:00");
  expect(inZone("2026-12-09T08:00:00-07:00", "Asia/Dubai")).toBe("2026-12-09T19:00:00+04:00");
  expect(inZone("2026-12-09T14:30:00+04:00", "Asia/Dubai")).toBe("2026-12-09T14:30:00+04:00");
  expect(inZone("2026-12-09T23:00:00Z", "Asia/Dubai")).toBe("2026-12-10T03:00:00+04:00");
  expect(inZone("2026-12-09", "Asia/Dubai")).toBe("2026-12-09");
});
