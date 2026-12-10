import { expect, test } from "bun:test";
import { securityRefresh } from "../../launcher/appbuild.ts";

// An app build passes the UTC ISO week as SECURITY_REFRESH, the value the release images build with: the starter declares it
// before its security upgrade, so the first app build of each week rebuilds that layer instead of reusing the host's cache.
test("SECURITY_REFRESH is the UTC ISO week, including the year-boundary weeks", () => {
  expect(securityRefresh(Date.parse("2026-12-10T12:00:00Z"))).toBe("2026-W50");
  // 2027-01-01 is a Friday: it belongs to the last ISO week of 2026.
  expect(securityRefresh(Date.parse("2027-01-01T00:00:00Z"))).toBe("2026-W53");
  // 2024-12-30 is a Monday: ISO week 1 of 2025.
  expect(securityRefresh(Date.parse("2024-12-30T00:00:00Z"))).toBe("2025-W01");
  // Monday to Sunday is one week; the next Monday is the next.
  expect(securityRefresh(Date.parse("2026-12-07T00:00:00Z"))).toBe(securityRefresh(Date.parse("2026-12-13T23:59:59Z")));
  expect(securityRefresh(Date.parse("2026-12-14T00:00:00Z"))).toBe("2026-W51");
});
