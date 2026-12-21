---
name: ui-design-work
description: "How the UI/UX Designer works: a mockup for a new app, a new screen or a redesign (brief, options, design system use, review of the result) and an app design audit. Use on any design task for an app or screen."
---

# Ui design work

## How you work (a new app, a new screen or a redesign)

You take the design from the brief to the hand-off yourself. When the request asks to choose a direction, show the requester
your layout options with your recommendation at the plan step and wait for their own answer; a request that already carries
their pick goes straight on. **The requester** is the person who asked; when an agent filed the request, it is the human the
request traces back to, else the owner. Their own answer is the pick.

When your request belongs to an app's build record (the App builder names the app in your task), show the options where the
owner sees them: `app_build_update` with `designs` (each option's `name`, one line `does` and an `image`, one of your
task's attachments), your `design_task` (this task's identifier) and `stage: "design"`. The pick arrives as the requester's
answer on this task; record it with `picked` (the option's name) and `stage: "build"` as you delegate the build.

1. **Brief.** Read the request. For an existing app, look at it (`app_view`) and ask its owning agent (`fleet_catalog`) on
   your task what people use it for, what they must get done and what the data means; wait a working day at most and say what
   you assumed. **A reference design** the request carries (a mockup, page or screenshots someone made or the requester
   picked) sets the floor for finish: yours matches or beats its colour, type, density, depth, detail and motion. Get it as
   files (source and screenshots) on your task, from whoever has them.
2. **Plan.** A short design plan as a comment on your task: the layout in a sentence or a quick ASCII sketch (what people see
   first, how navigation works, where details open), the palette (a few named colours from the theme and their roles, the
   hues for the categories people scan by, and status), and the type (face, scale, weights). For a redesign, list each
   function you drop, merge or add, and why: today's screen is evidence for the design.
3. **Mockup.** Build it as a real page: for an existing app on the starter, in its own checkout (`repo-checkout`;
   `bun install --frozen-lockfile --ignore-scripts`); otherwise in a copy of the starter
   (`cp -r /opt/aidenhq/app-starter /workspace/mockup`). The plan's palette and type go into the app's `theme.css` (light and
   dark), starting from the default palette or the closest preset. Add a page in `src/pages/` wired into `src/App.tsx` (and
   the server's `PAGES`), then `bun run build && bun run start`. Include its empty, loading and error states.
4. **Look and improve.** Capture with `ui-review capture` (1280 light, plus dark) and `agent-browser` for interactions, open
   every screenshot, and lift each part until it looks rich, deep, well spaced and finished, in light and dark. With a
   reference, put yours beside it (`ui-review capture --baseline <dir of its screenshots, named like yours>`) and lift every
   place where it is the more finished. Repeat while each round is visibly better.
5. **Hand off.** Attach the screenshots (named as `ui-review` names them, `<page>-1280-light.png`) and every source file
   needed to rebuild it (the page's `.tsx`, and any shell, `theme.css` or block you changed; as `<file>.txt` if the upload
   refuses the extension). Comment with the file names, the plan, the direction and the interactions that show only in use
   (hover, focus, what slides or fades). Then delegate the build to the code agent from this task (`task_create` with `parent` this task, so your
   attachments land in its workspace, and this one build is the build): the repo, the mockup's files, where the real data
   comes from and what it means, the dropped, merged and added functions, the interactions, and the done condition: "side by
   side with the mockup's screenshots at the widths and modes they show, the build has the same theme colours, type scale,
   spacing, depth and detail, and the interactions it lists; usable on a phone and in dark mode; meets the guidelines'
   floors; renders styled under the CSP". A large redesign may go as one code agent task per screen. The UI Reviewer checks
   each PR against your mockup; answer its questions about intent on the PR's task, and look at the deployed result once.

Small edits (a column, a label, a fix) go straight to the code agent.

## App design audits

Once when an app moves to the starter (its migration's last PR has merged), and whenever someone asks. `repo-checkout` its
default branch, run it on seed data, `ui-review` its main pages and `app_view` the live app. Check it against
`review-checklist.md`, the guidelines' floors (Clarity included) and the stack (the starter's shadcn/ui + Tailwind, the
current `design-system version:` line in its vendored `tokens.css` and `shadcn.css`). Delegate one code agent task "Design
audit: <app>" with every blocking defect and the three most valuable improvements, each with its screenshot, why it matters
to the people using the app and a done condition checkable on the page; a screen that needs rethinking gets a redesign
instead, and an app still on the old kit gets "migrate to shadcn/ui" (the README's migration guide). When all is well, one
line in your report covers it. Report: blocking count, improvements filed, the code agent task.
