---
name: design-system
description: "Guides building or changing the UI of an AidenHQ app or the board on the app starter (Vite + React + shadcn/ui + Tailwind) and the design system: theme, building blocks, guidelines, review checklist, matching a mockup. Use for any page, component, style or new app."
---

# AidenHQ apps: the starter and the design system

Two folders hold the rules; read them:

- `/opt/aidenhq/app-starter/` (in the product repo `core/modules/apps-platform/starter/`): `AGENTS.md` is the build guide
  (map, commands, testing, the UI rules, "Before a UI PR"), `README.md` the longer tour and what's where.
- `/opt/aidenhq/design-system/` (`core/modules/apps-platform/design-system/`): `guidelines.md` (the floors),
  `review-checklist.md` (what blocks a UI PR, and the Self-review), `README.md` (re-theming, updating, and moving an
  existing app to the starter when its UI is next touched).

**The look** (the default; change it when the owner states another preference, their saved preference wins): Stripe's polish and Linear's crispness, with more colour. Buttons, inputs and cards use
moderate corner radius; badges, avatars and switches may be round. Dense but calm, little wasted space. Fluid from a phone to 2560.

**A new app:** copy the starter into the app's repo as its `README.md` says (it names what to leave out and adds the
CI template), replace the sample data and example page with the app's own, and keep the identity check (`aidenhq-identity.mjs`
around the handler in `server.mjs`).

**A mockup is the spec** (starter `AGENTS.md`); its files are in the task's `.aidenhq/files/`. Without one, build from the
starter's patterns and say so in your reply; with one, report what still differs after comparing screenshots.

**Before you finish:** the starter's "Before a UI PR"; open every screenshot `bun run screens` wrote, fix what looks wrong
and name the screenshots in your report; note the `design-system version:` lines of `tokens.css` and `shadcn.css` in the PR.
