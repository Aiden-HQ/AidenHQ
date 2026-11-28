# models-claude

## What it does

Claude as the model provider, on your own Claude plan (Pro, Max, or a Team or Enterprise seat that includes Claude Code),
with no API key. Every model call (Aiden's chat, reviewers, graders, summaries) runs the unmodified Claude Code binary,
pinned in the computer image with auto-update and non-essential traffic off, signed in with your own Claude login on your
server. AidenHQ never reads, copies or stores that login and never calls Anthropic's API itself.

Models are Claude Code's aliases: `sonnet` (the default and the checker, at medium effort) and `opus` (the advisor);
`fable` when your plan has it. Haiku isn't offered: it can't drive the function calls the fleet's tools need.

## Connect

On the model step (`/setup/model`), choose Claude and Continue with Claude. Sign in to claude.ai in the page that opens,
copy the code it shows and paste it back. Your server runs `claude auth login` in its own box (the claude box) and keeps the
login there (outside the data dir, so backups never copy it; a restored server signs in again); it then makes one test call. Before the first call you acknowledge that your prompts,
code, tool results and screenshots go to Anthropic under your plan's consumer terms; we recommend turning "Help improve
Claude" off in claude.ai's privacy controls.

## How it works

- Each request becomes one message to a tool-free `claude -p` (stream-json) in the claude box, one process per request.
  A request with function tools gets a JSON envelope: either function calls (the caller runs them and asks again with
  their results) or a final answer in the caller's own format, checked and repaired once if invalid.
- One process is kept warm for the owner chat's shape, so a chat answer starts in well under a second; every other call
  starts its own (about 2 seconds).
- Usage and its API-equivalent cost come from Claude Code's own result; Costs labels it an estimate paid by your plan.
  When the plan's session, weekly or Opus limit is hit, model calls pause and you are told once.
- Engineers' jobs run on engine-claude with the same login (the job box gets the login folder).

## New installs

In the default bundle. It does nothing until Claude is chosen on the model step.
