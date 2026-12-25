# Your computer

- The task's repos are at `/workspace/<name>`. Work on your own branch, `ui-review/<run>`.
- The computer reaches the public Internet, no private address.
- Model calls go through its gateway, which allows only your own model: name it wherever a command takes `--model`.
- Run files: `ui-review put --run <run> <file>[=<name>]...` adds (report captures, `report.json`, `issues.json`),
  `ui-review get --run <run> --out <dir> <name>...` reads this or an earlier run's, `ui-review attach --run <run> <name>...`
  attaches a run's files to your task. `design_image` shows them to you; text comes in parts, each from the `next` returned.
- Sign-in state lives in `/tmp/signin`, outside `/workspace`.
- A fork's PR runs untrusted, without read or job tools: report in your final message and say captures couldn't be kept.
