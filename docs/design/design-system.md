# Design system for agent-built apps

(The board has its own kit and guide: [board-ui.md](board-ui.md). The two share the taste, not tokens.)

Apps that Engineers build use shadcn/ui + Tailwind on a shared theme, with a small set of floors instead of a template.
Usage and migration live in `core/modules/apps-platform/design-system/README.md`; this note is how the pieces fit.

- **Stack:** the app starter (`core/modules/apps-platform/starter/`) is Vite + React + TypeScript, Tailwind CSS 4, shadcn/ui
  components generated into `src/components/ui` as source (on Radix via `radix-ui`) and lucide icons. A small `node:http`
  server (`server.mjs`) serves the build, `/api/health` and the app's API; its one runtime dependency is `pg`, for the data
  helpers in `src/server/` (the app's own database and the sources it declares), so the image carries only the production
  `node_modules`.
- **Theme:** `tokens.css` (Radix Colors: the neutral palette, each colour written once as `light-dark()`, all AA) is the only source of colour; every other palette, `warm`, `contrast` and `data` included, is a preset (`presets.json`). `shadcn.css`
  maps it onto shadcn's variables and Tailwind's colour names, so components need no edits; `presets/` are optional themes
  and an instance re-themes by overriding tokens or shadcn variables. Two names collide: the tokens' `--accent` (brand
  fill) and `--border` (a width), so Tailwind's `accent` maps to `--surface-hover` and `border` to `--line`. `dark:`
  follows `<html data-theme>`, set by `public/theme.js` before first paint.
- **CSP:** `script-src 'self'` and `style-src 'self' 'nonce-...'` (a fresh nonce per page in a meta tag), never
  `'unsafe-inline'` or a CDN. Radix's runtime `<style>` tags carry the nonce; Radix Toast replaces Sonner, which injects
  an unnonced style. The starter's test checks the header.
- **Where it lives:** `core/modules/apps-platform/design-system/` (guidelines, checklist) and the starter, which holds the theme (`src/styles/`: `tokens.css`, `shadcn.css`, `presets/`).
  The agent computers' image takes both as build contexts (`/opt/aidenhq/design-system`, `/opt/aidenhq/app-starter`). The catalog is the starter's dev-only
  `catalog.html` (`bun run catalog`).

## Rules

- **Floors, not a template.** Only the floors in `core/modules/apps-platform/design-system/guidelines.md` bind (contrast,
  focus, URLs, states, Clarity: plain words, one visible primary action, low noise; the board meets them too) and the stack. Layout, navigation, colour, type and motion are
  guidance; the starter's blocks and shell are optional, and the designer fits each app to its people and job. The
  handbook says what good looks like, never a list of looks to avoid. An owner correction first changes or deletes an
  existing rule.
- **Behaviour rules from the owner's corrections:** filters apply instantly, URL state, partial updates (no reload that
  loses focus), details in a drawer, status first, sources on facts, honest empty states, no invented dates or internal
  labels on screen.
- **UI review on request.** The UI Reviewer is a professional designer someone asks (the owner, Aiden or another agent) to
  review a PR or an app; nothing triggers it and it sets no commit status. It reports verified bugs (obvious, major
  breakage the PR introduced; a quick look, when unsure it leaves it out) and design improvements ranked by impact (visual
  polish, ease of use), which never block (`core/modules/design/agents/ui-reviewer/AGENTS.md`). For a PR it judges the
  before|after pictures of each changed page (`ui-review --baseline`), dark mode included: what is broken in the after that
  was fine in the before. Its model is set on the agent's Settings tab.

## Pieces

| Path | What |
|---|---|
| `core/modules/apps-platform/design-system/` | `guidelines.md`, `review-checklist.md`, `README.md` (usage and migration) |
| `core/modules/apps-platform/starter/` | The app starter: blocks, `server.mjs`, example dashboard, catalog, e2e tests |
| `core/image/ui-review/` | The review engine: `capture` (screenshots at every width and theme, measurements, axe, vitals, layout checks, diffs), `routes`, `review` and `fix-check`, all to `report.md` |
| `core/modules/design/` | The UI/UX Designer's and the UI Reviewer's handbooks (no scheduled audit: the designer audits an app when it moves to the starter, and on request) |
