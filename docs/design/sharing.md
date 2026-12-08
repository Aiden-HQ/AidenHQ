# Sharing a local module

The owner publishes one of the instance's own modules (`modules/<name>/` in the instance repo, tier `local`, `library`
included) to a public GitHub repo with a `marketplace.json`. Another instance adds that marketplace at a pinned commit and
installs the module through the usual grants diff and AI review. Spec: `docs/superpowers/specs/2026-11-22-agent-anatomy-design.md` §5.

## What leaves

What a module carries, read as git blobs at one instance commit (`kernel/src/module-share.ts` `exportModule`):

- `module.yaml`, as written, with these exceptions (the preview lists each under "not shared", with its reason):
  - an agent's `reports_to` and `image`;
  - a routine whose `agent` isn't in the module;
  - a routine with a literal `event.resource`.
  - The module gets `isolation: trusted` when an agent's effective grants include a write or destructive tool, or it
    carries code. An importer runs a third-party module untrusted unless it says so, and saying so is new authority on
    the importer's apply card. New authority from a marketplace's module is the importer's owner's: his own Library Save decides
    it at filing, and an agent's apply of it goes to the AI reviewer and then to him. A shared module never carries the
    product's control-plane powers.
- each agent's `agents/<key>/AGENTS.md`;
- `skills/**`;
- each service's build folder (`services.run.<svc>.build`, `./web` or `.`): its code, Dockerfile and lockfile. `build:`
  stays as written: an importer builds it itself (below). A file there that a share can't carry exactly is a finding,
  not a quiet change. A share carries text without file modes, so a binary file or an executable one blocks it; set a
  mode in the Dockerfile (`RUN chmod +x`).

Every file that isn't Markdown is listed as code. Any other file in the folder (a stray `memory.md`, a binary outside a
build) is listed as not shared. The limits are 100 files and 512 KB.

**Never shared:** memory (it lives on the kernel's data volume), the owner profile (`owner/profile.md`), vault secrets and
setting values. None of them is a module file.

**The scan is a backstop.** It blocks the share when the text holds any of these:

- a vault secret or an instance-set setting value of 6+ characters, plain, base64 or URL-encoded;
- a memory fact or profile line of 20+ characters;
- a known token or key shape;
- another local module's path, or the instance repo's name.

Findings name the file and the kind, never the value.

**Limit.** Prose can carry owner data in words the scan can't match: a paraphrased fact, a colleague's name in a handbook.
The preview shows every file whole for that reason, and the owner reads it before he saves.

## The flow

In the new core the same flow runs from the Contents tab of a local module's page (`core/web/src/ModuleShare.tsx`). The preview is the library hub's
`share_preview` (`whole: true`: the kernel's scan, then every file's text) joined with the github module's `publish_tip` read (the tip the share lands on,
the files it drops from the module's folder, or the refusal as a `conflict`); the browser's Save sends only `{module, repo, ref, source, base, digest}`, from the
Board session only (`POST /api/library/share`, `src/runtime/share-port.ts`). The kernel reads the module again, refuses a changed digest and files the owner's
own `github.publish_module` with those files; the write's own check re-reads the tip and refuses a moved branch. The steps below are the legacy ones, kept
for what each part guards.


1. **Preview.** The Share section of a local module's page calls `POST /api/modules/share/preview {module, repo, ref}`,
   which goes to the kernel's `POST /v1/modules/share/preview`.
   - The kernel exports the module at the instance's main.
   - It asks the code host for the destination (`POST /aidenhq/v1/publish/tip` on the github service): the branch's tip,
     whether the repo is private, and whether a `<module>/` folder or marketplace entry there belongs to another source.
   - The answer shows the files (whole only when nothing blocks), what isn't shared and why, the findings, the effective
     grants, any code and the services an importer builds from it, a private-repo warning, and `{source, base, digest}`.
   - `digest` is sha256 of the canonical `{source, files}` (`modules/github/service/src/share.ts` `digestOf`).
2. **Save.** "Publish exactly this" files a settings change of kind `share`, bound to that preview's `module, repo, ref,
   source, base, digest`.
   - The board files it as the owner's own settings task. It accepts the board's signed-in session only, never an MCP
     client, and it is the only change on its task.
   - The kernel (`POST /v1/modules/share`) checks the session's account (`settings-change.ts` `ownerTask`). It checks the
     module's folder at main is unchanged since `source`, exports again at `source` and refuses a finding or a different
     digest. It then files `github.publish_module` through `writes.fileKernel` with `owner`, decided as his account at
     filing (Tier 2, `via: save`).
3. **Publish.** `github.publish_module` is `floor: 2, filer: owner, stale: fail`.
   - `filer: owner`: no job, module or kernel filing without the owner's save may file it. `admit()` refuses it for
     everyone, and `admission` gives it to no job.
   - The code host's plan (`plan.ts` `publishModulePart`, `service.ts` `stateFor`) refuses:
     - the product or instance repo, a `local/` repo, and a name that isn't `owner/name`;
     - a missing or private repo, and a folder or entry that isn't this module's;
     - files whose digest isn't the preview's, and a tip that isn't `base`.
   - The record's own args and target `{repo, ref, commit: base}` are the preview's durable evidence.
   - At execution the kernel re-plans (revalidation). A moved tip fails the record ("preview again"): `stale: fail`, never
     refiled.
   - The code host's commit assembly (`commitOnHead`, on `ref`) writes the previewed files under `<module>/` and removes
     any other file there. It adds the `marketplace.json` entry `{name, source: "./<module>"}`, keeps an existing one, and
     makes one commit on `base`, pushed without force.

The end-to-end check is `services/board/test/share-e2e.test.ts` (V4).

## Installing a shared module

The importer adds the marketplace (`marketplaces:` with the repo and a commit) and turns the module on. Compile reads it as a
third-party module (tier `unlisted`, or `verified`/`community` when the library index lists exactly that commit), and its
routines are created paused. An install from the board's Library resumes exactly that module's routines once the apply lands.

### A module with services: run only the source the owner saved

No third-party code is built or run on the importer's host. A marketplace module's `build:` service is built in the gVisor
build box ([sandboxing.md](sandboxing.md) "Build box") from the module's pinned commit. It runs only from the source the
importer's owner saved: the pinned commit and each build folder's content hash (the artifact record's `input`, minus the
builder). Any build of exactly that source may run; the output digest is recorded for audit only.

1. **Preview.** The Library's plan (`settings-change.ts` `libraryPlan`) hashes each build folder at the commit it would
   install. That covers every service the module declares, so one a setting turns on later is saved too. Each line names
   the exact source: ``service web: builds and runs source 1a2b3c4d5e6f from its commit …, in a build box``. Nothing is
   built to preview it.
2. **Save.** The install writes the hashes into the module's pin: `modules: - { id, sha, source, inputs: { web: <hash> } }`.
   The plan digest the owner's Save binds covers those lines.
3. **Run.** Compile refuses a marketplace `build:` service whose folder doesn't hash to the saved input. The apply then
   builds it in a box before the switch (`ensureLocalImages`), as it does the instance's own services. A saved input that
   is new or changed in instance.yaml is an `owner` line (`authority.ts` `inputChanges`): whoever files it, the owner
   decides after the AI reviewer. The owner's own Library Save is that decision.
4. **Rebuilt, no tap.** A product release that moves the builder, a new host or a pruned image rebuilds from the same saved
   source with no owner tap. The module's page notes it: "Rebuilt here from that source …" (`rebuilt.json`, written by
   the apply into the board's state folder).
5. **A new source.** A new version needs a fresh Save. The module's page links to the Library's dialog ("Check for an
   update"). It plans the commit the marketplace lists now and shows what changes: the new sources, the authority diff and
   any module its new `requires` turn on. Its routines stay as the owner left them. A module the marketplace no longer
   lists keeps running what was saved.

An untrusted third-party module (the default for one from a marketplace) may carry such services too. They get a module
service's usual isolation (its own network, no host mounts), and they run only from the source its owner saved. It still
may not declare connections. Apps from a remote source stay unsupported.

## New installs

- **Without GitHub** (the module off), the Share section says "Sharing needs GitHub connected." While GitHub is signed
  out, the preview answers the code host's "GitHub isn't connected".
- **A fresh install has no local modules** until the owner or an agent makes one (`library` holds agent-made skills and
  routines), so nothing is shareable at first.
- **Another owner's modules** share the same way. Only tier `local` modules are shared. Official and imported modules come
  from their own marketplaces.
- **Importing a module with services** needs the computer launcher's build route (on by default with agent computers).
  A fresh install builds nothing until the owner opens the module in the Library. A host without the box can't install one:
  the plan says so.
