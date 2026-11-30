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

### A module with services: run only a Saved digest

No third-party code is built or run on the importer's host. A marketplace module's `build:` service is built in the gVisor
build box ([sandboxing.md](sandboxing.md) "Build box") from the module's pinned commit, and it runs only as the image digest
the importer's owner saved:

1. **Preview.** The Library's plan (`settings-change.ts` `libraryPlan`) compiles the install to find the services that will run,
   then builds each one in a box, or finds it already
   built (`kernel/src/local-images.ts` `previewImages`). Each line names the exact image the service will run:
   ``service web: runs image sha256:…, built in a build box from its commit …``. A first build can outlast the board's
   request. The plan then answers "open it again in a few minutes" while the build goes on.
2. **Save.** The install writes the digests into the module's pin, `modules: - { id, sha, source, images: { web: sha256:… } }`.
   The plan digest the owner's Save binds covers those lines. A build that came out different before the Save (another
   digest) moves the plan, and the Save is refused (409): he reads the new plan and saves again.
3. **Run.** Compile refuses a marketplace `build:` service with no saved digest. It names the tag compose runs and the
   saved digest in `config/local-builds.json`. Before the switch, the apply requires that tag to be present here as exactly
   the saved digest. It never builds one, since a new build is another image. The apply planner refuses a commit that
   starts running any other image (`savedImageProblems`), by a moved pin, a new digest or a setting that turns a service on. A saved digest that is new or changed in instance.yaml is an `owner`
   line (`authority.ts` `imageChanges`): whoever files it, the owner decides after the AI reviewer.
4. **Again.** A new version of the module, or an image this host lost (a new host, a pruned image), needs a fresh Save.
   The module's page links to the Library's dialog ("Save its images"). It builds at the commit the marketplace lists now,
   shows what changes and the new digests, and saves them. Its routines stay as the owner left them. The built image is kept (labelled `aidenhq.keep`, and named by
   the last two generations' `local-builds.json`), so a retry or a rollback needs no rebuild.

An untrusted third-party module (the default for one from a marketplace) may carry such services too. They get a module
service's usual isolation (its own network, no host mounts), and nothing runs until the owner saves its digest. It still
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
