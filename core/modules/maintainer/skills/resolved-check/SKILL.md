---
name: resolved-check
description: "Finds open issues that merged work already fixed and gives each a fixed verdict. Use for the daily sweep of recently merged PRs against open issues."
---

# Already resolved?

A wrong verdict costs more than a miss, and finding nothing is a good run.

- Start from the PRs merged in the last 96 hours. A PR often fixes an issue it never names, above all when it removes or reworks code: search by its words and paths.
- Fixed means the current code shows the reporter's case can no longer happen, or delivers all they asked. Skip it if someone still reproduces it, a maintainer keeps it open, or a fix PR or `fixed` mark is already on it.
- Give `fixed` with the `pr` and `merge_sha`, why in a sentence or two, and ask them to comment with the version if it still happens after updating.
- End with each issue you examined and the evidence, one line each.
