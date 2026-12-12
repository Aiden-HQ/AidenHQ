# Module API 3

Module API 3.0.0 is the first major after the public module contract was versioned (ADR 0027,
[R:design.module-api]). It removes contract surface that nothing used or that misled authors. It also reshapes a few
manifest keys into one form each. No module loses a power: whatever an official, local or third-party module could do on
module API 2, it can still do on 3.

A module made for module API 2 (`core: ^2.x`) is refused by a 3.0.0 kernel, with a line saying so. To move one:

1. From an AidenHQ checkout, run `bun core/scripts/codemod-api3.ts <module dir>`. It rewrites `manifest.yaml` in place,
   keeps comments and formatting, and sets `core: ^3.0.0`. Running it again changes nothing. `--check` reports what it
   would change without writing. `--core "^2.0.0 || ^3.0.0"` writes a range for both majors, but only use it when the
   manifest uses none of the reshaped keys below.
2. Make the code changes in "Module code" below by hand. The codemod rewrites manifests only.
3. Load the module, or run `bun core/scripts/check-local-modules.ts <instance dir>` for an instance's local modules.

## Manifest changes (the codemod makes these)

- **A connection's `auth` is a union on `kind`.** The forms are:
  - `{ kind: none }`;
  - `{ kind: oauth, register, scopes, ... }`, with what sat under `oauth:` lifted one level;
  - `{ kind: header, header, secret }`;
  - `{ kind: secret_map, ... }`;
  - `{ kind: path_token, path_token, ... }`;
  - `{ kind: credential, credential }`.

  `auth: none` is now `auth: { kind: none }`.
- **`calls` is `{ as?, paused_by?, tools? }`.** The tool lists that sat beside `as` and `paused_by` move under
  `calls.tools.<connection>`.
- **A recipe is a `recipe:` block.** `needs`, `uses`, `web_search`, `group` and `sample` move under `recipe:`, and
  `kind: recipe` goes: the block's presence is what makes a recipe.
- **`setup_flows` steps are a union on `kind`.** Each kind takes only its own keys. A valid step needs no change.
- **`tools.named` implies read.** A named tool is listed once, under `named`. It no longer also goes under `read`. Listing
  it in both lists is still accepted.
- **Dead keys are gone:** a routine's `wake`, `when` and `webhook`, and a setting's `editable`. Nothing read them.
- **`core:`** is `^3.0.0`.

## Now refused at load (fix by hand)

These were accepted before but did nothing, or failed later at runtime. Module API 3 refuses them when the module loads:

- **A bad settings declaration:**
  - a key that isn't lowercase letters, digits and `_`;
  - a key that looks like a secret (`token`, `secret`, `password`), which belongs under `secrets`;
  - `apply: host`, which only the core's own settings use;
  - a `writers` entry that isn't one of the module's own write or destructive tools.

  Before, each of these only dropped the module's settings, with a problem report.
- **Official-only rules:**
  - `services.<name>.share: true` on a local or third-party module;
  - `${settings.owner_name}`, `${settings.owner_email}` or `${settings.door_url}` in a local or third-party service's env;
  - `closes_labelled` on a third-party module.

  Before, each was ignored at runtime.
- **`signins[].route.https_only`** is removed. No manifest used it.

## Module code

- **Event handlers do database work only, in 5 s.** Module API 2.0's delivery contract (30 s, any host call) is gone. A
  handler that calls a tool, fetches over http or returns a `call` effect from an event delivery now fails that delivery.
  The fix:
  - The handler records what it owes in its own tables and appends a `<module>.due` event.
  - A subscription on its own `<module>.due` (its work pass) makes the calls. A `call` effect's `of` names the source
    events it acts for, so it carries their authority.
- **Official-only helpers moved** to `@aidenhq/core-sdk/official`. That subpath is not part of the module API and may
  change in any release. It holds:
  - the maintained-repos helpers;
  - `listDriveFiles`;
  - `noInstanceDetails` and `withoutInstanceDetails`;
  - `closedIssues` and `issueRefs`;
  - the `linked:state` types.
- **Dropped SDK exports:**
  - `AGENT_FIX`, `TRIAGE_CAP_PER_AUTHOR_DAY`, `TRIAGE_ADMISSION_PER_AUTHOR_DAY`;
  - `instanceDetailsIn`, `DriveFile`;
  - `clipTruncated`: use `capText(text, bytes)` instead.

  `SETTING_KEY`, `SECRET_LOOKING` and `MODULE_NAME` are new exports.
- **`ctx.host(name, args)` for a function `HostFns` doesn't list is deprecated.** Call a listed function, typed. The
  untyped form goes at module API 4.
- **The host function `notify` is now `notify.send`.** `ctx.notify(...)` is unchanged; only a module that speaks the
  worker protocol itself sees the new name.
- **The `health` hook is gone.** No module implemented it and the kernel never called it. A connection's
  `health: { tool }` check is a different key and stays.
- **The SDK no longer reads vendor error text.**
  - A source whose vendor refuses a page token it handed out must throw `CursorInvalid` itself. An error that merely says
    "invalid cursor" is now an ordinary failure, retried.
  - A tool that is rate limited ends its read with `RetryAt` (the module's own error, which reaches the caller as the tool
    result's `retryAt`). `readTool` no longer parses `rate_limited: … resets at …` from the words.

## Tools removed

- `code.push` and `code.push_reviewed`. They have refused since coding sessions were retired. Publish from a computer
  with `aidenhq publish` (`code.publish`, `code.publish_reviewed`). A grant that names either is dropped.
- The github module's `github_release_graduate`, removed in #4648.
- A routine key ending in `-check-in` no longer limits its run to one comment on its own task. No module used it.
