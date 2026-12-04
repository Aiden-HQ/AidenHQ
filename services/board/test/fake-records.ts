// The kernel's records as the board reads them (records.ts), held in memory: a card is `card({...})`, filed with `file`.
import type { Approval, Records } from "../src/records.js";

export const card = (o: Partial<Approval> & { id: string }): Approval => ({
  issueId: "t1", identifier: "WOR-1", action: "apply", target: "x", digest: "d".repeat(40), args: {}, sentence: "s", reads: "", changes: "c", cost: "", details: "", requestedBy: "r", requesterId: null,
  tier: 2, reason: "", reasonCode: null, review: null, reviewCode: null, state: "pending", decidedBy: null, decidedAt: null, usedAt: null, outcome: null, outcomeText: null, wait: null,
  createdAt: "2026-11-10T10:00:00.000Z", updatedAt: "2026-11-10T10:00:00.000Z", ownerReason: null, replaced: false, panel: false, reviewFirst: null, wakes: true, live: false, ...o,
});

export function fakeRecords(cards: Approval[] = []): Records & { cards: Approval[]; settings: { task: string; changes: unknown[]; credential?: unknown }[]; proposals: { task: string; body: unknown; credential?: unknown }[] } {
  const proposals: { task: string; body: unknown; credential?: unknown }[] = [];
  const settings: { task: string; changes: unknown[]; credential?: unknown }[] = [];
  const list: Records["list"] = async (state, { task, limit = 100, tier0, kinds } = {}) =>
    cards
      .filter((a) => (!task || a.issueId === task || a.identifier === task) && (state === "owner" ? a.state === "pending" && a.tier === 2 : state === "pending" ? a.state === "pending" : state === "finished" ? a.outcome : state === "approved" ? a.state === "approved" || a.state === "running" : true))
      // As the kernel's reads: `tier0` adds the Tier 0 rows, and leaving it off drops them.
      .filter((a) => tier0 || a.tier !== 0)
      .filter((a) => !kinds?.length || kinds.some((k) => a.action === k.replace(/^github\./, "") || a.action === k))
      .slice(0, limit);
  // The paged live read (records.ts `live`): every approved or running card, whatever its tier, in one page here.
  const live: Records["live"] = async () => cards.filter((a) => a.state === "approved" || a.state === "running");
  // `recent` is every state, as the kernel's own list is; `live` is the states a card can still act in.
  const allOf: Records["allOf"] = async (state, kinds, task, _maxPages) =>
    cards
      .filter((a) => !task || a.issueId === task || a.identifier === task)
      .filter((a) => (state === "recent" ? true : state === "owner" ? a.state === "pending" && a.tier === 2 : state === "pending" ? a.state === "pending" : state === "approved" ? a.state === "approved" || a.state === "running" : a.state === "pending" || a.state === "approved" || a.state === "running"))
      .filter((a) => !kinds?.length || kinds.some((k) => a.action === k.replace(/^github\./, "") || a.action === k));
  return { cards, settings, proposals, list, live, allOf, one: async (id) => cards.find((a) => a.id === id), advisories: async () => [], explain: async () => { throw new Error("no such record"); }, connectionHealth: async () => ({}), connectionOk: async () => {}, validate: async () => ({ ok: true }), sharePreview: async () => { throw Object.assign(new Error("no kernel"), { refused: true }); }, share: async () => { throw Object.assign(new Error("no kernel"), { refused: true }); }, libraryPlan: async () => { throw Object.assign(new Error("no kernel"), { refused: true }); }, install: async () => { throw Object.assign(new Error("no kernel"), { refused: true }); }, appFiles: async (repo, path) => (path ? { head: "c".repeat(40), path, text: `// ${repo} ${path}\n` } : { head: "c".repeat(40), files: [{ path: "server.mjs", bytes: 9 }, { path: ".env", bytes: 3 }, { path: "prod.env", bytes: 3 }, { path: "keys/deploy.pem", bytes: 3 }, { path: ".oxlintrc.json", bytes: 3 }] }), moduleBase: async () => "a".repeat(40), proposeModule: async (task, body, credential) => (proposals.push({ task, body, credential }), { record: "k-00000000000000aa", tier: 1, state: "review" }), settingsChange: async (task, changes, credential) => (settings.push({ task, changes, ...(credential ? { credential } : {}) }), { record: "k-0000000000000001", tier: 1, state: "review" }) };
}
