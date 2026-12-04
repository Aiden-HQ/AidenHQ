# Aiden-first story for the README, docs and aidenhq.ai

Date: 2026-12-04. Status: approved by the owner.

## Why

Users like two things most. First, Aiden, the chief of staff, runs their day: keeps track of everything, cuts the
noise, follows up with people, so they focus on what matters. Second, it just works: it solves problems by itself,
improves itself and builds missing features itself; it gets the job done one way or another. Today every surface leads
with the Agent OS and gives Aiden one sentence, then turns into reference material (building-blocks table, models,
architecture, licence).

## Decisions (owner)

- Keep "open-source Agent OS" in the hero's second paragraph (owner's final hero copy, 2026-12-04).
- Keep the headline **"Powerful agents, made easy."**: it gives AidenHQ the bigger surface.
- Follow it immediately with **Aiden as the lead example** (chief of staff running your day), then: add other agents
  from the catalog, or build your own from one sentence.
- A second theme, **"It just works"**: fixes its own problems, improves itself, builds what's missing.
- Scope: README, docs/USAGE.md, docs/concepts.md, and every aidenhq.ai page (html + md twin, llms.txt).

## Story order (README and site home)

1. Hero (approved text): "Powerful agents, made easy." Then: "Build a team of AI agents that works for you 24/7. Start with Aiden, your AI chief of staff, who keeps track of everything, cuts the noise, and handles routine work so you can focus on what matters. Grow your team with agents from the pre-built catalog, or create one by describing what you need in a single sentence." and, as a second paragraph, "AidenHQ is an open-source Agent OS. Run it on your own server with any model." Install. (Aiden is "it", as everywhere else in the product copy.)
2. Meet Aiden: a concrete day (morning brief "4 things need you, the rest is handled"; chases a quiet reply with a
   drafted nudge; "where does this stand?" answered with sources; meeting action items tracked to done).
3. No standalone "It just works" section: it is one card in Meet Aiden (problems fixed without you by the Fleet Steward and
   DevOps, corrections become rules, missing features built by its own Engineers through reviewed PRs; every message that
   reached you is reviewed so it doesn't need to again). The hero animation is Aiden's morning.
4. Add any agent in one sentence: catalog (Ship, Maintainer, EA, Security, ...) and build in one sentence (Agent
   Architect); the agent-creation animation lives here. The Agent OS explained here in 2-3 lines, as the reason the agents
   are powerful.
5. Trust: approvals, own computer, grants, one spend limit, data on your server, git history.
6. FAQ, install.

README only: after the story, a short "How it works" and the docs table; the building-blocks table, models table,
architecture and security detail move to (or already live in) docs/concepts.md, docs/architecture.md and
docs/configuration.md, linked.

## Approaches

- **One writer per repo, one PR each (chosen):** keeps one voice across pages. 
- Page-by-page rewrite: inconsistent voice, more PRs. Rejected.
- Site-only: leaves the README (the GitHub front door) on the old story. Rejected.

## Constraints

- Every claim true of the product today (check the code/docs; e.g. new installs start working, not "quiet"; one
  install-wide spend limit, not per-agent caps; HTTPS public door by default, not tailnet-only).
- Plain words, short sentences, no internal ids; site styles and partials reused, no new design system.
- UI floors: AA contrast, one primary action per section (install), checked at desktop and phone.

## Left to the builder

Exact copy, which existing scene partials to reuse or retitle, FAQ wording.

## Builder rules

- Content leaving the README is confirmed present at its destination (or moved there in the same PR); the PR body lists
  every removed block and where it lives now.
- "It just works" claims hold on any install: cite the doc or code path for each (Fleet Steward, DevOps Engineer,
  correction capture, Engineer PRs on the instance repo). Our own instance's Maintainer on the product repo is not a
  per-install feature.
- Grep both repos for stale strings ("starts quiet", "capped per agent", "Agent OS for building", tailnet board URL) and
  fix every copy: `_partials/head.html` meta/OG, FAQ structured data, `site.webmanifest`, `prompt.md`, `llms.txt`.
- Grep for tests that assert README/docs text and for links to moved README anchors.
- Site: `sh web/build.sh && bun test ./web/worker.test.mjs`; twins and sitemap in step; visual check at 1512, 1920,
  2560 and phone.
