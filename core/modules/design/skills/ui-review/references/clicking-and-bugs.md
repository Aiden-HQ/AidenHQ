# Clicking pass and bugs

## Clicking pass

After the capture (and the route check on a local build). Budget: 20 minutes and $3 per app per pass.

```sh
ui-review flows review --out flows.md
ui-review browser start --url <app url> --session /tmp/signin/state.json --mode <the pass's mode> --out browser [--record review/recordings] &   # prints `cdp port <port>`; the guard covers every tab
codex exec --skip-git-repo-check -m openai/gpt-6.2-sol -c model_reasoning_effort=low <the gateway provider flags of show-the-fix.md step 1> -C /workspace \
  "Follow /opt/aidenhq/skills/dogfood/SKILL.md, attaching with agent-browser --cdp <port>. Work the flows in flows.md and write clicks.json as flows.md says." < /dev/null
```

Run it in the background, check that it started, and stop it at 20 minutes. If it stalls, run it once more on the unvisited
flows and list what stays unvisited in the notes. A Delete, Pay or Send the guard blocked is listed under "Blocked
requests", not a finding.

## Bugs

```sh
ui-review bugs review [--model <id>]                       # leads into candidates.json, from the captures
ui-review repro clicks.json --out review [--session /tmp/signin/state.json] [--mode <m>] [--model <id>]
ui-review review ...                                       # after repro: it takes the friction items
```

Turn a lead into `steps` in `clicks.json` (`kind: "bug"`). `repro` replays it twice in fresh browsers, and `report.json`'s
`bugs` is what you report, each with steps and before|after. For a PR, run the same `clicks.json` on the base into a scratch
folder and drop bugs that show there too.
