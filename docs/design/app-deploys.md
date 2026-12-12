# App deploys: post-deploy checks, images from source, compose apps

How an app deploy is checked, built and run by the apps platform and its launcher. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`; a bare `src/...` or file name inside a section about a module is that module's own (`core/modules/<module>/`). The index is `core/AGENTS.md`.

## Post-deploy checks

- Post-deploy checks (`core/modules/apps-platform/src/deploy.ts` `postCheck`, over `render.ts` `checkApp`, app_check's own): once a generation is healthy and before it takes the public route (the renderer and the agent probe reach the candidate directly by its generation, `gen` on `apps.facts`, `apps.render` and `apps.agent_probe`), a deploy runs the identity gate, the front page and the agent API, and a hard finding records it `failed` and rolls back; a rollback target (the deploy's own, or `app_rollback`) is judged by health and the identity gate alone (an answer without sign-in stops it and every healthy record of its image, a probe that could not run refuses nothing: it is routed and recorded "not checked"); a generation is routed only when its checks pass; a restart runs none. The checks take what the call has left above the rollback reserve (under 20 s they are skipped, said in the record); an install with no renderer (no computer image) notes that nothing was checked. A page render queues for one of two slots as long as its call lives (`apps.render` has no wait limit; a call that ended stops waiting). Records carry the generated `summary`, never page text.

## App images from source

- App images from source (`src/apps/app-images.ts`, legacy `compose up --build`): `apps.image` takes the app's `own_repo`/`repo`
  (only repos sessions may reach; never a third-party module's app) at its branch's head (default `main`) or a commit on that
  branch (a preview: its PR's head as the code host names it now), sends the app folder's tree (`GitCache.appContext`, links
  kept) to the launcher's `PUT /app-builds/<id>`, and the launcher builds that folder (its `.dockerignore` honoured) on the host
  daemon's BuildKit (`launcher/appbuild.ts`: fixed flags, no entitlement, secret, ssh or build arg; tag `aidenhq-app/<app>:<id>`
  labelled `aidenhq.keep`), answering the image's local id. One build per app, repo, folder and commit (`ab-<hash>`): a repeat
  call, a restarted kernel or a preview joins it. Each `app_deploy` ask is the app's one `pending_deploys` row (the newest ask
  wins, so a late build never deploys over a newer deploy): it pins the commit (`apps.commit`), waits 100 s for the build,
  then answers `building` and hands the ask to the kernel (`apps.deploy_when_built`), which files it again as the app builder,
  in the background, once the build has ended (a failed build raises the app's incident); the module's minute tick re-arms
  handed asks after a kernel restart (`src/pending.ts`). A healthy deploy keeps its image and its rollback target and
  removes the app's other built images (`apps.image_keep`); a purged preview takes its own. The updater caps the daemon's build
  cache every 4 hours and after each update (a week's unused, then 15% of Docker's disk within [20, 45] GB, legacy
  `prune-docker.sh`; the daemon's own GC at the same ceiling).

## Compose apps

- Compose apps (`src/apps/app-compose.ts`, legacy `compose up`): every service of the app folder's compose file (a service with
  `profiles` never starts, as legacy) is a container of the app's generation, at most `APP_SERVICES_MAX` (5) of them. The main
  service publishes the app's port (else it is the only one, or the one `health.url` names): the gate, health and requests reach
  it. Each other service is built from its own folder (one build per folder and options) or pulls its `image:`, which
  `apps.image` pins by registry digest through the launcher's `POST /app-pulls` (never the platform's or an app's own name), so
  `deploys.run` (the main's settings, plus `service` and `services`) restores the whole generation on a restart or rollback. The
  launcher runs them in `depends_on` order (waiting on `service_healthy`, by the service's own healthcheck, and
  `service_completed_successfully`) with the main's hardening, limits, capabilities, isolation and `/run/secrets` and the file's
  `restart` (compose's default `no`; the main service is always `unless-stopped`); each
  takes a fixed address on the app network claimed beside the page-render jobs (`launcher/appnet.ts` `claimAddresses`) and
  every container names every service with `--add-host` (Docker's DNS fails under gVisor). Named volumes are the Docker volumes
  `<run id>_<key>` (legacy compose's own names), anonymous ones (the file's and the image's
  `VOLUME`s) the service's own across generations, all removed with the app; a compose volume at `/data` takes the place of a
  stateful app's platform volume. A replacement never takes the replaced main's address. `health.url` naming another service probes that service (`healthService`); status is the generation's (running
  only when every service runs, restarts summed, `services` listed), `app_logs` takes `service` and `tail`.
