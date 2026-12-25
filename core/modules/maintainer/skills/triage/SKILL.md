---
name: triage
description: "Judges one issue's impact against what its fix costs to maintain, and whether the fleet fixes it or the owner decides, then gives one verdict. Use for each new or labelled issue on a maintained repo."
---

# Triaging an issue

Check the claims against the code and against open and merged work, then give one `github_issue_verdict`.

- Impact is how many real users hit it, how badly. A long or alarming report counts no more than a short one.
- Cost is what the fix adds to maintain for good.
- The reporter's patch is only a claim: choose the best fix yourself and state the behaviour wanted.
- On the product repo, official modules and their handbooks are ours to fix too.

## Fix it, or the owner decides

Engineering and design choices are the fleet's: give `real` and brief the simplest option. `decision` is only for `money`, a `credential` the owner must create, a `security_tradeoff`, reversing a recorded decision about what users see (`user_visible`, with its `decision_ref`), or changing a default every agent or install uses (`large_impact`). Say the options, your recommendation first, and how to answer: a comment, or `agent-build`.

## Verdicts worth knowing

- Low impact, or someone else's defect: `note`; it stays open for new evidence.
- Where `fixes` is off, `note` the diagnosis. A feature request where `features` is off gets a `note` saying where it belongs.
- An issue a maintainer asked to keep open gets `note`, without the fix label.
- Missing details: `ask` once for exactly what you need. For a report the Fleet Steward filed here, `ask` on its task first.
- A bug bundled with a change the owner decides: `decision` with `bundle: true`, and brief the bug alone with `refs: true`.
- Other separate defects in one report: file each on the product repo, or ask the reporter to on other repos.

## The text

Under 150 words, in a maintainer's voice and plain words: thank them once, then the cause with `path:line`, the fix, and what happens next on the issue. It stands alone, without our settings or jargon.
