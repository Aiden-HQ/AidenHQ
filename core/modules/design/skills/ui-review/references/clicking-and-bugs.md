# The clicking pass and bugs

Detail of the "Clicking pass" and "Bugs" steps in SKILL.md. "Show the fix" step 1 is in `show-the-fix.md`.

## Clicking pass

After the capture (and the route check on a local build), work the app's flows like a person, within 20 minutes and $3 per
app per pass:

```sh
ui-review flows review --out flows.md          # per page: flows of at most 6 steps, each with a persona and what should happen
ui-review browser start --url <app url> --session /tmp/signin/state.json --mode <the pass's mode> --out browser [--record review/recordings] &   # prints `cdp port <port>` (also browser/browser.json); the guard covers every tab you open; --record: a webm per flow
codex exec --skip-git-repo-check -m openai/gpt-6.2-sol -c model_reasoning_effort=low <the gateway provider flags of "Show the fix" step 1> -C /workspace \
  "Follow /opt/aidenhq/skills/dogfood/SKILL.md, attaching with agent-browser --cdp <port>. Work the flows in flows.md and write clicks.json as flows.md says." < /dev/null
```

Run it in the background and look only at the start (it is working, not stuck on stdin); stop it at 20 minutes. When it stalls
or loops on one page, run it once more on the flows still unvisited; flows still unvisited then are listed in the report's notes.
Stay in the mode: a Delete, Pay or Send the guard blocks is listed under "Blocked requests" and is not a finding.

## Bugs

A bug reaches the report only through `repro`:

```sh
ui-review bugs review [--model <id>]                       # leads into candidates.json, from the captures (before|after with a baseline)
ui-review repro clicks.json --out review [--session /tmp/signin/state.json] [--mode <m>] [--model <id>]
```

`candidates.json` is leads only: turn a lead you can reproduce into steps in `clicks.json` (`kind: "bug"` with `steps`) and it is
replayed; a candidate without steps stays out of the report. `repro` replays each bug twice in fresh browsers and writes into
`report.json` only the ones that showed both times; `friction` items it replays once and hands to `ui-review review` (run
`review` after `repro`). Report what `report.json`'s `bugs` holds, nothing else, each with its before|after and its steps. For a PR, run `repro` on the base
build too (the same `clicks.json`, into a scratch folder) and drop every bug whose title also verified there: the base's own
defects are not the PR's.
