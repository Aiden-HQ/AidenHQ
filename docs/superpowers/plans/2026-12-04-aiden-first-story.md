# Aiden-first story Implementation Plan

> **For agentic workers:** two independent lanes, one per repo, built in parallel.

**Goal:** README, docs/USAGE.md, docs/concepts.md and every aidenhq.ai page tell the approved story: "Powerful agents,
made easy." → Aiden runs your day → it just works → more agents (catalog or one sentence) → trust → FAQ/install.

**Architecture:** copy-only changes. Product lane (AidenHQ) lands first, then the site lane (aidenhq-distro), per the
distro CLAUDE.md cross-repo rule.

**Spec:** `docs/superpowers/specs/2026-12-04-aiden-first-story-design.md` (approved; hero text is verbatim there).

## Global Constraints

- Hero text verbatim from the spec; Aiden is "it".
- Every claim true on any install today, with a source (doc or code path) the builder checked.
- Plain words, short sentences, no internal ids, neutral examples (`acme`, `example.com`), no real names.
- Codex pre-push review per the product CLAUDE.md; Conventional Commit PR titles; PR against `main`, ready only when final.

## Builder checklist

1. A fact removed from the README that no longer exists anywhere in docs/ (lane A lists each removal and its destination).
2. A stale claim surviving in a twin, partial, meta/OG tag, FAQ structured data, `prompt.md` or `llms.txt`.
3. "It just works" claims that only hold on our instance (the product repo's Maintainer), not on a fresh install.
4. Broken links to README anchors that moved (grep both repos and the site).
5. Phone layout: the new Aiden section and hero wrap cleanly at 390 px; AA contrast in light and dark.

---

### Task A: Product docs (AidenHQ, branch `docs/aiden-first-story`)

**Files:** Modify `README.md`, `docs/USAGE.md`, `docs/concepts.md`; destinations for moved README facts as needed
(`docs/architecture.md`, `docs/configuration.md`).

- [ ] Rewrite README in the spec's order; then "How it works" (5-8 lines) and the docs table; licence paragraph stays short.
- [ ] Move the building-blocks table, models/spend table, architecture diagram and security posture out of README; confirm each fact exists at its destination or move it there.
- [ ] USAGE.md opens as "Your day with Aiden"; fix stale claims (board door, starts-quiet).
- [ ] concepts.md opens with Aiden, then the other blocks.
- [ ] Grep for tests asserting README/docs text and for links to moved anchors; fix them.
- [ ] Run every suite those greps touch (`~/.local/bin/tmo 600 …`).
- [ ] Codex review, fix important findings, push, open PR listing every removed block and where it lives.

### Task B: Site (aidenhq-distro, branch `site/aiden-first-story`)

**Files:** `site/index.html` + `index.md`, `site/agents/`, `site/safety/`, `site/start/`, `site/install/`,
`site/workspace/`, `site/apps/`, `site/modules/`, `site/integrations/` (html + md each), `site/_partials/*` as needed,
`site/llms.txt`, `site/prompt.md` (only stale claims), `site/sitemap.xml` (unchanged unless pages change).

- [ ] Home in the spec's order, reusing existing partials/styles (`scene-brief`, `scene-phone`, `scene-slack`, `scene-learn`, `scene-maintain`, `scene-architect`).
- [ ] Other pages: consistent with the story; fix stale claims (starts quiet, per-agent caps, tailnet-only).
- [ ] Head partial meta/OG description and any FAQ structured data match the new copy.
- [ ] `sh web/build.sh && bun test ./web/worker.test.mjs` passes.
- [ ] Screenshots at 1512, 1920, 2560 and 390 px, light and dark; fix wrap/contrast issues.
- [ ] Codex review, fix important findings, push, open PR.

### Integration (me)

- [ ] Read both diffs against the spec and the Review Focus list; render the site myself.
- [ ] Merge A, then B; deploy the site (`RELEASE_READ_TOKEN=… sh web/build.sh && bunx wrangler@4.160.0 deploy`).
