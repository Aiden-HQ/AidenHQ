// The Intake service's settle rate, by hand (not a CI test): N synthetic events through settle + the store, one page of 200 per
// transaction as the log reader commits them, then the judgment cut. Prints items/s.
//   node modules/intake/test/settle-load.manual.ts [N=20000]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../service/src/store.ts";
import { BUILTIN, type Ev } from "../service/src/rules.ts";
import { settlePage } from "../service/src/reader.ts";
import { createJudgment, COALESCE_MS } from "../service/src/judgment.ts";

const n = Number(process.argv[2] ?? 20_000);
const s = openStore(join(mkdtempSync(join(tmpdir(), "intake-load-")), "intake.db"));
for (const b of BUILTIN) s.putRule({ origin: "builtin", ...b }, Date.now());
for (let i = 0; i < 50; i++) s.putRule({ origin: "owner", match: { connection: "slack", author: [`U${i}`] }, action: "drop", source: `load:${i}` }, Date.now());
for (let i = 0; i < 500; i++) s.putMarker({ conv: `slack:C${i % 40}:${i}.0`, task: `task-${i}` }, Date.now());
const ev = (i: number): Ev => i % 3 === 0
  ? { connection: "google_workspace", resource: "owner@example.com", id: `owner@example.com:m${i}`, kind: "message", thread: `t${i % 900}`, author: `p${i % 300}@example.com`, text: "Subject line\nA short snippet of the message body.", ...(i % 6 === 0 ? { data: { automated: "list" } } : {}) }
  : { connection: "slack", resource: `C${i % 40}`, id: `C${i % 40}:${i}.0`, kind: "message", thread: `${i % 700}.0`, author: `U${i % 120}`, text: "a channel message of ordinary length about some piece of work" };
const t0 = performance.now(), at = Date.now();
for (let i = 0; i < n; i += 200) settlePage(s, Array.from({ length: Math.min(200, n - i) }, (_, k) => ev(i + k)), i + 200, () => ({ rules: s.rules(), marker: s.marker, canRoute: () => false }), at);
const settled = performance.now() - t0;
const t1 = performance.now();
const batches = createJudgment(s).cut(at + COALESCE_MS + 1).length;
const cut = performance.now() - t1;
const counts = s.counts(new Date(at).toISOString().slice(0, 10));
console.log(JSON.stringify({ items: n, settle_items_per_s: Math.round(n / (settled / 1000)), settle_ms: Math.round(settled), cut_ms: Math.round(cut), batches, counts }));
