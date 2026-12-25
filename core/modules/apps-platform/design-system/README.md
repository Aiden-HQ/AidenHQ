# AidenHQ design system

The default look and behaviour of every app agents build: shadcn/ui + Tailwind on Vite + React, from the app starter. In an
agent computer the starter is `/opt/aidenhq/app-starter/` and this folder `/opt/aidenhq/design-system/`.

| File | What it is |
|---|---|
| `guidelines.md` | The floors every app meets, and the stack. |
| `review-checklist.md` | What blocks a UI pull request, and the self-review. |
| starter `src/styles/tokens.css` | Colours, sizes, spacing, radius and durations: the `neutral` palette, light and dark, all AA. |
| starter `src/styles/shadcn.css` | Maps the tokens onto shadcn's and Tailwind's names, plus status, link and chart colours. |
| starter `src/styles/presets.json` | Theme presets (palette, accent, radius, fonts, density), all AA. Vite writes each to `src/styles/presets/<name>.css`; import one after `shadcn.css` and set `<html data-palette="<name>">`. |

The starter's `src/styles/` is the one copy of the theme. Its catalog (`bun run catalog`, `?palette=crisp&mode=dark`) shows
every block, component, shell and preset, for development only.

## Re-theming

Override tokens (`--accent*`, `--focus`, `--font`) or shadcn variables in a `theme.css` imported after `shadcn.css`, in
light and dark, checked for contrast. When the instance repo has `design/theme.css`, apps use it.

## Updating

Copy the starter's `tokens.css` and `shadcn.css` again and note the `design-system version:` line in the PR. Before 4.0.0,
`warm`, `contrast` and `data` were part of `tokens.css`: an app using one also copies `presets.json`, `scripts/presets.mjs`,
the `presets` plugin and `build.cssTarget` from the starter's `vite.config.ts`. Blocks and components are app-owned copies:
copy a missing or newer one from the starter when you need it.

## Migrating an existing server-rendered app

Do it the next time the app's UI changes, or when a design audit says so. Only the UI moves: data layer, API, auth and
migrations stay.

1. **API first.** Each page's data becomes a JSON route (`GET /api/<view>`, same query) from the same service functions.
2. **Add the client** from the starter (`index.html`, `vite.config.ts`, `tsconfig.json`, `bunfig.toml`, `components.json`,
   `src/` without the example page, `public/theme.js`, dependencies). Serve `dist/` as the starter's `server.mjs` does: a
   fresh nonce and the strict CSP, the same HTML for every client route, built in a multi-stage Dockerfile.
3. **One page at a time,** most used first, composed afresh from its mockup or the starter's blocks. Query parameter names
   stay, so old links work, and everything people could see and do stays unless the mockup changes it. Unmoved routes keep
   working.
4. **Retire the old UI** with the last page: templates, the old kit (`components.css`, `kit.js`) and its copy script. Run
   `ui-review capture` and `routes` on every page, then ask the UI/UX Designer for the app's design audit.
