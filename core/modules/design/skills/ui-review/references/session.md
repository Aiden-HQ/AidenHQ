# The session's computer

Detail of "Your computer" in SKILL.md.

- **Start it.** `design_run_start` first (SKILL.md "Report"), then `code_session` on the app's repo with a branch of this task's
  own (`ui-review/<run>`, never the default branch). The prompt holds every command you want run, the run id, and what to
  return: a final message under 4 KB with the coverage counts, the titles of the top improvements and bugs, and the names of
  the files it put on the run.
- **What it has.** The engine, Chrome and `agent-browser`, with the repo checked out at the session's base in `/workspace/repo`.
  It reaches the public Internet but no private address.
- **Models.** Its model calls go through the session's gateway, which allows only the session's own model (your own pick):
  name it with `--model` wherever a command takes one, in place of any other model a step or the task names.
- **Files to the run.** `ui-review put --run <run> <file>[=<name>]...` puts files on this task's run (the job tool
  `evidence-put`: testing-pass.md step 5): the report's captures, `report.json`, and for a pass with a repo `issues.json`
  (`ui-review issue-body`'s output). `ui-review get --run <run> --out <dir> <name>...` saves a run's files, an earlier run's
  too (the job tool `evidence-get`). `ui-review attach --run <run> <name>...` attaches files already on this task's run to
  the task itself (`evidence-attach`), for the comment's before|after images. You read them with `design_image`: a .json, .md or .diff file comes back as text, in parts
  of 10,000 bytes, each from the `next` the last part returned.
- **Sign-in state.** Keep `state.json` and anything of a sign-in in `/tmp/signin` (the computer's own, gone with it), never
  under `/workspace`, so none of it is committed or kept for a later run.
- **A fork's PR** (its head isn't on the repo's own branches) runs in an untrusted session: it gets no read tools and no job
  tools, so nothing reaches the run. Report from its final message alone and say the captures couldn't be kept.
