-- Product telemetry's one acknowledged cursor (lifecycle/telemetry.ts): how far into the event log the kernel's batches were
-- acknowledged, the last usage day sent, and the send's backoff. `install_id` is the updater's id the cursor belongs to (a cloned
-- host re-rolls it, and the cursor starts again at the head); `gen` moves on every consent change, so a send in flight when the
-- owner turned telemetry off never commits.
create table core.telemetry (
  workspace_id uuid primary key references core.workspaces(id) on delete cascade,
  install_id uuid,
  position bigint not null,
  usage_through date not null,
  lost integer not null default 0,
  failures integer not null default 0,
  gen integer not null default 0,
  next_at timestamptz,
  last_at timestamptz,
  last_ok boolean,
  -- The updater's last consent boundary this cursor was moved past (`TelemetryHost.since`).
  host_since timestamptz,
  -- The last consent boundary of any kind: nothing before it is sent, nor measured (an outage's start, for its recovery time).
  cut_at timestamptz,
  -- The owner's consent change this cursor last followed (settings `telemetryConsent`'s cut).
  consent_cut text,
  -- When the pending gap was first seen, so every retry sends the same event.
  gap_at timestamptz,
  -- Closed usage days as first built, resent unchanged until acknowledged.
  usage_pending jsonb
);
