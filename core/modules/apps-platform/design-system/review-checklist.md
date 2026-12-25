# UI review checklist

For every pull request that changes what people see, a mockup and an app design audit. A review is a quick look for
obvious, major breakage; taste is the designer's, and a mockup named as the task's spec fixes it for the build. Only what
the PR introduced blocks: a finding its base already had is not this PR's.

## Evidence and report

- `ui-review capture <url> --out after` and `ui-review routes <url> --out routes` from the app's folder review its
  `feature-map.json` (`--paths` narrows it). Capture the base with `--baseline` when you can run both. With a mockup, put
  the head beside its screenshots the same way.
- Evidence is screenshots taken now from the head under review. Try the main flow the PR touches once.
- Report the verdict, each blocker (screenshot, what is broken, the fix), then one short list of notes. Unsure is a note.

## Blocking

What must still hold on the pages the PR changes, where the base held it:

- [ ] The page renders styled, loads every resource and runs cleanly under the CSP.
- [ ] Each core flow the PR touches works and gives the right result.
- [ ] Every link renders its page on click, Back, Forward and reload, and the header's brand opens home.
- [ ] Every clickable element visibly acts.
- [ ] The data is present and right, and everything people could see or do is still there unless the request or mockup
      changes it.
- [ ] At desktop width content fits, overlaps nothing and can be reached.
- [ ] The primary flow works from the keyboard, and axe reports nothing critical.
- [ ] The guidelines' Clarity floors: plain words (an action or heading renamed into jargon blocks; other copy is a note),
      AA contrast on new text and controls in light and dark, exactly one filled primary action where there is a next step,
      no fact said twice, no raw ids in prose.
- [ ] With a mockup, the build matches it at a glance side by side: sections, states, views and look. Pixel nudges and
      differences from real data are notes.

## Notes

Everything else: polish, spacing, copy, edge states, phone and tablet nits, lesser axe findings, what the base already had.
For a screen that works but could serve its people better, suggest a mockup from the UI/UX Designer.

## Self-review before a UI PR

- [ ] On the starter's stack, colours from theme names, `tokens.css` and `shadcn.css` as vendored.
- [ ] Matches its mockup side by side at the same width and mode, interactions included.
- [ ] Checked at desktop and phone width, light and dark, with a clean console; `bun run test` passes and `bun run screens`
      screenshots are attached to the task.
- [ ] Meets the floors, Clarity included, and `ui-review routes` shows every link rendering and nothing under "To look at".
- [ ] Work in progress shows pending and disables its button; an error sits under its field; a destructive action confirms
      or offers undo; a toast keeps focus where it is.
- [ ] A seed mode runs the app locally with realistic data.
