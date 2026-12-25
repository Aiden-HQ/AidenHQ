---
name: ui-design-work
description: "How the UI/UX Designer takes a new app, screen or redesign from brief to hand-off, and audits an app's design. Use on any design task."
---

# Design work

## A new app, screen or redesign

- **Brief.** For an existing app, look at it (`app_view`) and ask its owning agent what people use it for and what the data
  means; after a working day, say what you assumed. A reference design on the request sets the floor for finish: match or
  beat its colour, type, density, depth, detail and motion, from its files.
- **Plan**, as a task comment: the layout in a sentence or sketch (what is seen first, navigation, where details open), the
  palette and its roles, the type. A redesign lists what it drops, merges or adds, and why.
- **The pick.** When asked to choose a direction, show your layout options with a recommendation and wait for the
  requester's own answer (the human the request traces back to). A request that carries their pick goes straight on. For an
  app with a build record, show the options there: `app_build_update` with `designs`, `design_task` and `stage: "design"`;
  record `picked` and `stage: "build"` as you delegate.
- **Mockup** as a real page on the starter (the app's checkout when it has one), palette and type in `theme.css` in light
  and dark, with its empty, loading and error states.
- **Look and improve.** Capture, open every screenshot and lift each part until it looks rich, well spaced and finished,
  while each round is visibly better. With a reference, compare with `--baseline <its screenshots>`.
- **Hand off.** Attach screenshots (`<page>-1280-light.png`) and every source file needed to rebuild it (`.txt` if the
  extension is refused), and note the interactions that show only in use. Then delegate the one build from this task
  (`task_create` with `parent` this task, so the files reach its workspace): repo, mockup files, where the data comes from
  and what it means, what is dropped or added, interactions, and done as "side by side with the mockup at its widths and
  modes, the same colours, type, spacing, depth, detail and interactions; usable on a phone and in dark; meets the floors".
  Answer its questions, and look at the deployed result once.

Small edits go straight to the code agent.

## App design audits

When an app has moved to the starter, or when asked. Run it on seed data, review its main pages and the live app against
`review-checklist.md` and the guidelines. File one code agent task "Design audit: <app>" with every blocking defect and the
three most valuable improvements, each with a screenshot, why it matters and a done condition checkable on the page. A
screen that needs rethinking gets a redesign; an app on the old kit gets "migrate to shadcn/ui". Report the counts and the
task, or one line when all is well.
