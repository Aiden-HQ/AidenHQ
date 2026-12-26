---
name: ui-review
description: "Reviews how an app or a PR's UI looks and works with the `ui-review` engine: capture, design review, proven fixes, bugs and a report with evidence. Use for any request to review, critique or improve an app's UI."
---

# Reviewing a UI

The engine `ui-review` captures, measures and asks the model; you choose the app, run it, judge what it finds, render the
top fixes and report. Work in `/workspace`, one folder per run: `review/` holds captures, `report.json` and `report.md`.

- **Start** with `design_run_start { target, kind: "review", model, app }` (`app`: its `app_list` name, else repo or URL
  host). Your computer: `references/session.md`.
- **A pass** (task "UI review pass: …"): read `references/testing-pass.md` before the first capture.
- **Run the app** as its `AGENTS.md` or README says, on seed or demo data and a local port, never a real database. A URL
  alone is reviewed as given, read only: clicks and the route check run on a `localhost` or `127.0.0.1` build. With no sample data, review the live app and suggest a seed mode.
- **A PR:** take its head with `aidenhq ship checkout <PR link> <head sha>` (lands on `ship-pr-<n>`) and put the base beside
  it (`git worktree add /workspace/base <base sha>`), each served on its own port. A head you can't fetch ends the run with
  a note saying so.
- **No repo and no local run:** use `web_view` or `app_view`, write the report's text yourself, and finish the run.
- **Pages:** the app's `feature-map.json`; without one, write `pages.json` from its router
  (`/opt/aidenhq/ui-review/prompts/router-read.md`), and `ui-review pages <url> --out review` fills gaps.

## The review

1. **Capture:** `references/capture.md`. Signed in: `references/signing-in.md`.
2. **Click through** the flows and confirm bugs: `references/clicking-and-bugs.md`.
3. **Compare:** `ui-review refs /opt/aidenhq/ui-review/refs/references.json --out review/refs`, adding pages
   `library.owner-taste` lists (two per site at most).
4. **Review**, with the owner's taste and the app's brand or guidelines written to files when there are any:
   `ui-review review review [--taste taste.md] [--brand brand.md] --refs <refs.json> --model <the session's model>`.
   Open each cited image, drop what the picture doesn't show, and sharpen the vague into values.
5. **Show the top fixes** (local builds): `references/show-the-fix.md`.

## Blockers a capture proves

A Clarity floor miss blocks on the capture alone: a second filled primary action, a next step that lost its only one, a
contrast miss on text or a control, a rename into internal jargon. Confirm it on head and base, keep what the PR
introduced, and report it under "Blocking" with the screenshot (page, width, theme).

## Report

Put the cited captures, before|after pairs, fix diffs and `report.json` on the run (`ui-review put`), then
`design_run_finish { run, report }`. Then one task comment: blockers, improvements ranked (with before|after attached by
`ui-review attach --run <run> <names>`), confirmed bugs with their fix, and short notes on pages with no before; then
`task_close`. A GitHub PR also gets one comment with the headlines. A fix to land goes to the code agent with the diff and
how you will check it.

## Learning taste

Each design correction the owner makes becomes a rule in `library.owner-taste` (`library_change`, a `skill` change; add the
skill to yourself once): what to do, with the value, and why; mark a guess `(inferred)`.
