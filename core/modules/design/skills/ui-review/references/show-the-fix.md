# Show the fix

For the top 3 improvements (or the pass's count), on a local build. Without one, report them as text and say why.

First capture into `review/` any page not yet there at each fix's width and 390, so collateral has a before.

Fix one at a time in a throwaway copy of the repo (`cp -r`). The repo's text must not configure the fixer, so delete its
agent files and start a clean history:

```sh
find . \( -iname 'CLAUDE*.md' -o -iname 'AGENTS*.md' -o -iname 'GEMINI*.md' -o -name '.claude' -o -name '.codex' -o -name '.cursor' -o -name '.cursorrules' -o -name '.windsurfrules' -o -name 'copilot-instructions.md' -o -name '.mcp.json' \) -prune -exec rm -rf {} +
git init -q && git add -A && git commit -qm base
```

1. Implement headless through your gateway (`OPENROUTER_BASE_URL`, `OPENROUTER_API_KEY`), with no settings but the fixer's
   own: `claude -p "<improvement>" --model anthropic/claude-sonnet-5.5 --setting-sources user`, with `ANTHROPIC_BASE_URL` =
   `OPENROUTER_BASE_URL` without `/v1`, `ANTHROPIC_AUTH_TOKEN` = the key, `ANTHROPIC_API_KEY` empty and the three
   `ANTHROPIC_DEFAULT_*_MODEL` set to the model; or `codex exec --ignore-rules` on `openai/gpt-6.2-sol` with a provider
   whose `base_url` is `OPENROUTER_BASE_URL`, `env_key = "OPENROUTER_API_KEY"`, `wire_api = "responses"`.
2. Rebuild, then `ui-review capture <url> --paths <page> --widths <w> --themes <t> --baseline review --out fix-N`.
3. Recapture every other page at that width and 390 with `--baseline review --out fix-N-all`. Pages changed by 0.1% or more
   ("Look at these first") go in `fix.collateral` and are shown with the fix.
4. `ui-review fix-check review/<shot> fix-N/<shot> --width <w> [--taste taste.md]` prints `{ wins, accepted }`. Accepted:
   keep `git add -A && git diff --cached` as the fix and the pair (`fix.status: "shown"`, `wins`). Rejected: keep the
   improvement as text (`"rejected"`, `wins`). Build failed: `"failed"`, with its first error line as `why`. Then
   `git reset -q --hard && git clean -fdq`.

Name the pictures `fix-N-before-<shot>` and `fix-N-after-<shot>`, put those names in `fix.before` and `fix.after`, and write
each `fix` into `review/report.json`.
