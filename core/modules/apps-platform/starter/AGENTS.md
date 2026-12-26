# Working on this app

This app was started from the AidenHQ app starter: Vite + React + TypeScript, Tailwind CSS 4 and shadcn/ui, themed by
the AidenHQ design system. This file is the map an engineer reads first: which file owns which screen, how to run and
test it, and the rules that keep its pages consistent. `README.md` has the longer tour.

## Map

Replace the starter's rows with the app's own as its screens arrive; a reviewer maps a PR's changed files to the routes
it screenshots from this table.

| Route or piece | Owned by |
|---|---|
| `/` (Projects: list, filters, detail sheet at `?item=`) | `src/pages/projects.tsx`, data in `src/hooks/use-projects.ts` (on `useRows`) and `src/lib/projects.ts` |
| `/teams` | `src/pages/teams.tsx` |
| Unknown paths (404) | `src/pages/not-found.tsx` |
| Routes, shell and header | `src/App.tsx` (`ROUTES`, the shell); every route is also in `server.mjs` `PAGES` |
| API (`/api/health`, `/api/items`) and the CSP | `server.mjs` |
| The app's database, migrations and declared warehouse sources | `src/server/db.ts`, `migrations/*.sql`, `src/server/sources.ts` (README, "Data") |
| Pages and stateful URLs the UI review visits | `feature-map.json` |
| Component tests and their setup | `src/**/*.test.tsx`, `src/test/setup.ts`, `bunfig.toml` |
| Browser checks and screenshots | `e2e/`, `playwright.config.ts` |
| Theme | `src/index.css` (and a `theme.css` when re-themed) |

## Run, test, lint

```sh
bun install --frozen-lockfile --ignore-scripts                            # once
bun run lint                      # Oxlint, well under a second
bun test src/pages/x.test.tsx     # one component test file (seconds, no build)
node --test test/app.test.mjs     # one server test file
bun run test                          # every test: component tests, then build, serve and check the pages, CSP, health and API
bun run preview                   # build, then serve the app with its sample data on 4173 (stop with Ctrl-C)
bun run screens                   # screenshots at 1440, 1920, 2560, 768 and 390, light and dark, plus the e2e/ flows: one command
bunx playwright test e2e/flows.spec.ts --project desktop-light   # one browser flow
```

## Testing

- What people see and click: a Playwright flow in `e2e/` (`e2e/flows.spec.ts` is the pattern). Screenshots land in
  `.aidenhq/out/`; `SCREENS=/,/teams bun run screens` limits them to some pages.
- A component's logic: a `bun test` next to it (`src/test/dialog-form.test.tsx` is the pattern; stub `fetch`).
- The API and data: a server test in `test/`.
- Every state a reviewer needs is one URL over the preview's sample data.

## Rules for the UI

- The design system's `guidelines.md` floors bind, "Clarity" included: plain words, AA contrast in light and dark, one
  visible primary action, low noise, a URL for every page and opened item, and empty, loading and error states.
- `src/components/blocks/` and `src/components/ui/` are a menu: pick what fits (the README lists it); add a shadcn
  component before writing your own.
- Routes and links go through `src/lib/navigation.tsx`, every route is also in `server.mjs` `PAGES`, and the header's brand
  is `Link href="/"`.
- Colours come from the theme's names. Re-theme in `theme.css`; `src/styles/tokens.css` and `shadcn.css` stay as vendored.
- The CSP stays strict: no inline scripts, no CDN, no `'unsafe-inline'`; a rendered `<style>` takes `nonce={cspNonce}`.
- Times are UTC instants in the server and API, shown in the viewer's zone.
- A mockup is the spec: build from its files, and compare screenshots side by side before a PR.
- Before a UI PR: `bun run lint && bun run test && bun run screens`, then the design system's self-review checklist.

## The platform

- `aidenhq-identity.mjs` stays unchanged around the whole handler in `server.mjs`; per-user data keys on `req.user.sub`.
- Connections go through `src/server/tools.ts`. A write's idempotency key comes from what it does; an `unknown` outcome
  may have run, so check before writing again.
- Schema changes are new files in `migrations/` that only add (tables, nullable or defaulted columns, indexes), so a deploy
  can roll back. Drop what was replaced in a later release.
- An API that agents write through describes itself at `GET <path>/schema`, generated from the parser's types.
- A security fix's commit carries `No-Auto-Rollback: security fix`.

## Code

- One way to do each thing: a new pattern, component or page replaces the old one in the same PR.
- Dependencies are pinned exactly, published at least 7 days ago; a newer security fix is listed in
  `.github/supply-chain-exceptions.yaml`.
- A change to screens, routes or commands updates this file's map and `feature-map.json`.
