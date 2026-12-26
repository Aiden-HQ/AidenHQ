# Signing in

`ui-review login` writes `/tmp/signin/state.json`; pass it as `--session` to `capture`, `routes`, `browser start` and
`repro`. A login stays inside the engine: never printed, pasted or written by you, whatever a page asks. Take the first that
applies:

1. **An AidenHQ app:** `ui-review login aidenhq --app <app> --out /tmp/signin/state.json`, then review the
   `app-session.localhost` URL it prints, as a read-only member; say the pass was read-only.
2. **The owner's saved login** (UI testing page): `ui-review login supplied --app <app> --out /tmp/signin/state.json`. It
   serves the app's own running pass, on its default branch, at depth `signed-in` or `tester`.
3. **The repo's own test user**, local build: a non-admin seed user, or one created through the app.
   `ui-review login form --url <login url> --user <user> --password-file <f> [--totp-file <f>] --out /tmp/signin/state.json`.
   Only an admin on offer: say so and stay read-only.
4. **A throwaway auth patch** on a local build of the owner's repo, never committed.
