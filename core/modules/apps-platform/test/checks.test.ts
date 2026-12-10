import { expect, test } from "bun:test";
import { summary } from "../src/checks.ts";
import { identityProbes, judgeIdentity } from "../../../src/apps/index.ts";

// What a deploy record may say: generated words, never a path that can carry a token.

test("a health url's path, which can carry a token, is never named in an identity finding or a summary", () => {
  const probes = identityProbes({ expose: true, api_paths: ["/api/agent"], health_path: "/hooks/s3cr3t-token/health?k=1" });
  const head = probes.filter((p) => p.method === "HEAD");
  expect(head).toHaveLength(2);
  // The request itself still goes to the real path.
  expect(head.map((p) => p.path)).toEqual(["/hooks/s3cr3t-token/health", "/hooks/s3cr3t-token/health"]);
  const open = judgeIdentity(probes.map((probe) => ({ probe, status: probe.method === "HEAD" && probe.forged ? 200 : 401 })));
  expect(open.ok).toBe(false);
  expect(JSON.stringify(open)).not.toContain("s3cr3t-token");
  expect(summary([{ probe: "identity", ...open }])).toContain("HEAD the health path with a forged identity answered 200");
  const silent = judgeIdentity(probes.map((probe) => ({ probe, status: probe.method === "HEAD" && probe.forged ? 0 : 401 })));
  expect(JSON.stringify(silent)).not.toContain("s3cr3t-token");
});
