# Checking a local module end to end

A one-off live check (never CI) that a local module with code runs as an official module does: its service built in a build
box from the instance commit, an upstream connection, a warehouse source and an agent. The offline proof is
`scripts/test/local-module-e2e.test.ts` over the fixture `scripts/test/fixtures/local-echo/`.

Use a throwaway VM installed with the distro installer and a throwaway instance repo, never a live instance.

1. **Fresh install.** Copy the fixture to the instance repo's `modules/local-echo/`, push, then `aidenhq-apply --wait`.
   - Expect `apply timing:` lines and `generation <n> is good`. On a host that never switched before, the apply seeds the
     launcher's `config/computers.json` from the staged compile so its first build box can start.
   - `docker ps --format '{{.Names}} {{.Image}}' | grep local-echo-svc` shows `aidenhq-local/local-echo-svc:<16 hex>`, and
     `docker inspect -f '{{.Config.Labels}}' <image>` shows `aidenhq.local:1`.
2. **Use.** Ask the `echoer` agent (a `TEST` task) to call `echo_say` and one `docs` tool. Expect both replies; before the
   Context7 key is saved, the `docs` call says how to connect.
3. **Engineer apply.** Have an Engineer change `modules/local-echo/service/src/main.mjs`. Expect a `kernel.apply` card with
   `code changes in local-echo (review)`, any lockfile as one line, and the AI reviewer deciding it; after it lands, one build.
4. **Upgrade.** Move `instance.yaml` `product:` to a later main commit with the same builder, then apply. Expect no `/build`
   in `journalctl --user -u aidenhq-computers` for this apply, the same image ID, and step 2 still working.
5. **Rollback.** `ops/rollback.sh <previous n>`. Expect the previous tag to run with no rebuild.

Clean up the VM when done. The build box alone can be checked on any host without touching its stack: stage a context in a
temp folder, run the builder with the flags in `services/computer/builder.ts` `buildRunArgs` on the computers network,
`docker load` the tarball, run it with `--network none`, then remove the container, the image and the folder (2026-11-30:
the fixture's service built in 4.6 s and answered `/healthz` on the reference host).
