---
name: design-system
description: "How we build and check an app's UI and platform plumbing: the app starter, the design system, our look and the UI checks. Use for any app code, page, component, style, mockup or new app."
---

# Apps: the starter and the design system

- **Start from what's there.** `/opt/aidenhq/app-starter/` is what a new app is copied from (its `README.md` says how);
  its `AGENTS.md` holds an app repo's own rules and stays in the copy. `/opt/aidenhq/design-system/` holds the floors
  (`guidelines.md`), what blocks a UI PR (`review-checklist.md`) and re-theming and migration (`README.md`).
- **An older app** whose `AGENTS.md` lacks the platform rules: `references/platform-contract.md`.

## Our look

The default; a preference the owner states wins.

- Stripe's polish on Linear's crisp, efficient layout, with more colour.
- Rich, purposeful colour: the categories people scan by get their own hues, status reads at a glance.
- Real depth where layers meet: subtle shadows, tinted surfaces, a gradient where it earns attention.
- Moderate corners on buttons, inputs and cards (badges, avatars and switches may be round). Normal-size type.
- Dense but calm: plenty on screen, little wasted space, fluid from a phone to 2560.
- Crafted detail: hover and focus states, tabular numbers, aligned baselines, real icons. Every screen looks finished
  and specific to its app.

## A mockup is the spec

Its files are on the task (`.aidenhq/files/`). Build from them, compare side by side, and say what still differs.
Without one, build from the starter's patterns and say so.

## Look at it before you finish

- `bun run screens` runs the seeded preview, screenshots the pages in light and dark into `.aidenhq/out/`, runs `e2e/`
  and stops the app (`SCREENS=/,/items bun run screens` for some pages). An app without this setup gets it from the
  starter in your PR.
- Include the worst case (`?seed=worst`: long diacritic name, very long email, one-letter name, missing field, counts of
  1 and 1,284, empty list).
- Then the engine's checks, from the app's folder after `bun run build`:

  ```sh
  PORT=4173 node server.mjs & pid=$!; sleep 2
  ui-review capture http://127.0.0.1:4173 --widths 1280 --themes light --out .aidenhq/out/review; shots=$?
  ui-review routes http://127.0.0.1:4173 --out .aidenhq/out/routes; routes=$?
  kill $pid; [ "$shots" -eq 0 ] && [ "$routes" -eq 0 ]
  ```

  Done is nothing blocking in either `report.md`, every control under "To look at" visibly acting, and the screenshots
  opened and attached. `agent-browser` serves a quick ad hoc look.
