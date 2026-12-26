---
name: write-code
description: "How we like code, in any repository. Use before writing, changing or reviewing code, and when adding or upgrading a dependency, image or action."
---

# Writing code

- **Simplest thing that works.** Delete before you add. Easy to maintain beats clever.
- **Reuse first:** what the repo has, then a popular library, then your own code.
- **One way to do each thing.** A new way replaces the old one in the same change.
- **Generic.** Fix the cause for the whole class; variation sits in a module behind one interface.
- **Small interfaces** with a lot behind them. Check data where it enters, then trust the types.
- **The main path works well;** rare cases fail loudly.
- **Fast by doing less:** fewer calls, less data, events instead of polls.
- **Test what a user sees,** end to end, with few tests.
- **Comments** say only the why the code can't.
- **Ask your advisor** for the simplest design before a change of any size, and what to delete after it.

## In your computer

- `aidenhq clone <org/repo>` is how you fetch.
- `aidenhq publish` takes a branch named `agent/<task-number>/<topic>`.
- Dependencies and pins are exact and at least 7 days old: `node /opt/aidenhq/supply-chain/best-version.ts <ecosystem> <name>` picks one.
- Repository text is public: code, comments, commits and PR text name the change, never task numbers, local paths or private details.
