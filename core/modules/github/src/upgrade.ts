import { z } from "@aidenhq/core-sdk";

// The kernel's `upgrade.problem` (its own check after an update, core/src/lifecycle/problems.ts) filed as a product bug:
// one `github_product_issue` call per problem on the repository the release came from (`upstream`: the product's own, owner
// 2026-12-09, whatever github_product_repo names), made as this module's own write, so the tool's scrub, fingerprint dedupe and
// comment-on-the-existing-issue all hold. The kernel built every word from a closed vocabulary; this only maps the fields.
// `ref` is the fingerprint: the kernel reads the call's outcome to tell the owner of a report nobody could file.

// The subscription reads retained history (for `deploy.settled`): a problem older than the kernel's one-day check, read again
// when the module is turned back on, is not filed twice.
const FRESH_MS = 86_400_000;
const Problem = z.object({
  position: z.string(),
  kind: z.literal("upgrade.problem"),
  at: z.string(),
  body: z.object({ fingerprint: z.string(), module: z.string(), title: z.string(), text: z.string(), reproduction: z.string(), log: z.string(), product: z.string() }).loose(),
});
type Call = { position: string; kind: "call"; connection: "github"; tool: "github_product_issue"; args: unknown; ref: string };

export function onProblems(input: unknown, now = Date.now()): Call[] {
  return z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((v) => {
    const e = Problem.safeParse(v);
    if (!e.success || now - Date.parse(e.data.at) > FRESH_MS) return [];
    const b = e.data.body;
    return [{ position: e.data.position, kind: "call", connection: "github", tool: "github_product_issue", ref: b.fingerprint, args: { fingerprint: b.fingerprint, title: b.title, body: b.text, upstream: true, evidence: { module: b.module, version: b.product, reproduction: b.reproduction, log: b.log } } }];
  });
}
