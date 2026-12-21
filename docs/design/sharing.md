# Sharing a local module

The owner publishes one of the instance's own modules (tier `local`, `library` included) to a public GitHub repo with a
`marketplace.json`. Another instance adds that marketplace at a pinned commit and installs the module through the usual grants
diff and AI review.

## What leaves

The module's package, read as git blobs at the commit the install pins (`core/src/modhost/share.ts` `exportTree`), so no file
reaches a worker before the scan has passed it:

- `manifest.yaml`, `package.json`, `bun.lock`, `README.md` and `LICENSE`;
- the folders `agents/`, `skills/`, `prompts/`, `src/`, `migrations/`, `pages/`, `points/`, `graphql/` and `kits/`.

A module the package can't carry exactly is a finding that blocks the share, not a quiet change: another file in the folder, a
hidden file, a link, a binary or executable file (a share carries text without file modes), a file name outside letters,
digits, `.`, `_`, `-` and `/`, a manifest with no `version` or `core`, a module name that differs from its folder, and more
than 200 files or 800,000 characters. A skill, agent or routine's agent that comes from another of the instance's local
modules is a finding too: share it inside this module, or drop it.

**Never shared:** memory (it lives in the database), the owner profile, vault secrets and setting values. None of them is a
module file.

**The scan is a backstop.** It blocks the share when the text holds any of these:

- a vault secret or a setting value of 6+ characters (a short one only as a whole token), plain, base64, URL-encoded or inside a
  JSON string; a saved marketplace's address or pin counts as a setting value;
- a memory fact or profile line of 20+ characters;
- a known token or key shape;
- another local module's path, or the instance repo's name.

Findings name the file and the kind, never the value.

**Limit.** Prose can carry owner data in words the scan can't match: a paraphrased fact, a colleague's name in a handbook.
The preview shows every file whole for that reason, and the owner reads it before he saves.

## The flow

It runs from the Contents tab of a local module's page (`core/web/src/ModuleShare.tsx`). The preview is the library hub's
`share_preview` (`whole: true`: the kernel's scan, then every file's text) joined with the github module's `publish_tip` read (the
tip the share lands on, the files it drops from the module's folder, or the refusal as a `conflict`); the browser's Save sends only
`{module, repo, ref, source, base, digest}`, from the Board session only (`POST /api/library/share`,
`core/src/board/share-port.ts`). The kernel reads the module again, refuses a changed digest and files the owner's own
`github.publish_module` with those files; the write's own check re-reads the tip and refuses a moved branch.

- **Preview.** The answer shows the files (whole only when nothing blocks), what the share drops from the folder, the findings,
  a conflict with another source's folder or marketplace entry, and `{source, base, digest}`.
- **Save.** "Publish exactly this" accepts the board's signed-in session only, never an MCP client. The same preview is the same
  write: a second press settles on the first's outcome.
- **Publish.** `github.publish_module` (`core/modules/github/src/share.ts`) is the owner's own: no agent's grant names it, and a
  filing that is not his is a card for him. It refuses the product or instance repo, a name that isn't `owner/name`, a missing or
  private repo, a folder or entry that isn't this module's, files whose digest isn't the preview's and a tip that isn't `base`. It
  writes the previewed files under `<module>/`, removes any other file there, adds the `marketplace.json` entry
  `{name, source: "./<module>"}` (keeping an existing one) and makes one commit on `base`, pushed without force. A moved tip fails
  the write: preview again.

## Installing a shared module

The importer adds the marketplace (a repo and a commit) and turns the module on. It loads as a third-party module with an
official module's powers, apart from owner identity and isolation, and its routines run as declared. The share preview
already parses it as third-party (what that tier refuses is a `not-portable` finding) and shows what it would hand out on
an install like the sharer's; the Library's install dialog shows the same for the importer's own install.

## New installs

- **A fresh install has no local modules** until the owner or an agent makes one (`library` holds agent-made skills and
  routines), so nothing is shareable at first.
- **Another owner's modules** share the same way. Only tier `local` modules are shared. Official and imported modules come
  from their own marketplaces.
