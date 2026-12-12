# Product telemetry: the receiver

Installs report allowlisted health, update and usage events to `https://telemetry.aidenhq.ai/v1/batch`. This page is the
team's runbook for the receiver. What an install may send is the contract in `core/src/kinds/telemetry.ts`: strict objects of
enums, numbers, booleans and bounded patterns, so no free text, names, URLs or secrets can be sent. Each kind has one allowed
producer (the updater or the kernel). The producers (the updater's and the kernel's exporters) and the owner's on/off control
arrive in later changes. The `telemetry` setting exists now; the kernel pushes it to an updater only when that updater lists
the `telemetry` capability on `GET /status`. An older updater refuses a config with an unknown key.

## What the receiver keeps

The receiver stores each accepted event and one receipt per batch (the host facts it reported and how many events it refused)
for 90 days, per-install daily rollups for 13 months, and each install's id with the first day it was seen, with no expiry (for
growth counts). A Polygon owner email, when sent, is kept apart, is never readable by the dashboards or the query service, and
expires 90 days after the install was last seen. The sender's IP is used only in memory, for rate limits. An install's data is
deleted on request, and its later batches are dropped.

The data is unverified: anyone can post a well-formed batch, so it informs the team and never decides whether a release is
promoted.

## Compatibility

`core/src/kinds/telemetry.ts` is the one contract, envelope `v: 1`. Event kinds are appended; an incompatible change to a kind
ships as a new kind, and the receiver keeps decoding old kinds while old releases send them. A new kind must be deployed on the
receiver before a release that sends it is cut: until then the receiver refuses those events and keeps the rest of each batch.
Every kind has a valid example for each producer allowed to send it in `core/src/kinds/telemetry-examples.ts` (a test enforces
it), and the distro's release workflow posts those examples, built from the release's own contract, to the live receiver's
dry-run endpoint before each cut and stops it on any refusal.

The receiver itself (ingest, storage, dashboards, deploy) and its runbook are in the team's private repo
`Aiden-HQ/aidenhq-telemetry`, which validates with this contract file at a pinned product commit.
