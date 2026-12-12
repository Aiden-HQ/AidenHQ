-- The telemetry database. Idempotent: deploy.sh applies it on every deploy. Tables keep their data; views and the refreshable
-- rollup views are recreated. One raw table (`events`) holds every kind as a JSON string; readers dedupe with FINAL or the views.
CREATE DATABASE IF NOT EXISTS telemetry;

-- Raw events, 90 days. A resent event has the same (install_id, id) and the same `at`, so it lands in the same partition and
-- the merge keeps one row.
CREATE TABLE IF NOT EXISTS telemetry.events (
  install_id UUID,
  id FixedString(32),
  kind LowCardinality(String),
  at DateTime64(3, 'UTC'),
  received_at DateTime64(3, 'UTC'),
  producer LowCardinality(String),
  release LowCardinality(String),
  data String
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(at)
ORDER BY (install_id, id)
TTL toDateTime(at) + INTERVAL 90 DAY;

-- One row per batch (a retried batch has the same key): the host environment it reported and what was rejected, 90 days.
CREATE TABLE IF NOT EXISTS telemetry.receipts (
  install_id UUID,
  batch_key FixedString(32),
  received_at DateTime64(3, 'UTC'),
  sent_at DateTime64(3, 'UTC'),
  producer LowCardinality(String),
  release LowCardinality(String),
  os LowCardinality(String),
  os_major Nullable(UInt8),
  arch LowCardinality(String),
  docker_major Nullable(UInt16),
  host_kind LowCardinality(String),
  exposure LowCardinality(String),
  install_age_days UInt32,
  tz_offset_min Int16,
  accepted UInt32,
  rejected UInt32,
  rejected_kind UInt32,
  rejected_producer UInt32,
  rejected_shape UInt32,
  rejected_time UInt32
) ENGINE = ReplacingMergeTree
ORDER BY (install_id, batch_key)
TTL toDateTime(received_at) + INTERVAL 90 DAY;

-- Polygon owner emails, kept apart: the reader role can't read this table. Gone 90 days after an install was last seen.
CREATE TABLE IF NOT EXISTS telemetry.contacts (
  install_id UUID,
  email String,
  seen_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(seen_at)
ORDER BY install_id
TTL toDateTime(seen_at) + INTERVAL 90 DAY;

-- Closed-day rollups, per install so a deletion covers them, 13 months. Recomputed from deduped raw rows (below), never fed
-- by inserts, so a resend can't count twice.
CREATE TABLE IF NOT EXISTS telemetry.daily_events (
  day Date,
  install_id UUID,
  kind LowCardinality(String),
  release LowCardinality(String),
  key String,
  n UInt32,
  computed_at DateTime
) ENGINE = ReplacingMergeTree(computed_at)
ORDER BY (day, install_id, kind, release, key)
TTL day + INTERVAL 395 DAY;

-- An install is active on a day it sent its daily heartbeat (usage.daily or host.daily for that day).
CREATE TABLE IF NOT EXISTS telemetry.daily_active (
  day Date,
  install_id UUID,
  release LowCardinality(String),
  os LowCardinality(String),
  host_kind LowCardinality(String),
  exposure LowCardinality(String),
  computed_at DateTime
) ENGINE = ReplacingMergeTree(computed_at)
ORDER BY (day, install_id)
TTL day + INTERVAL 395 DAY;

-- The first day each install was seen, kept past raw retention for growth counts.
CREATE TABLE IF NOT EXISTS telemetry.first_seen (
  install_id UUID,
  day SimpleAggregateFunction(min, Date)
) ENGINE = AggregatingMergeTree
ORDER BY install_id;

-- What a kind's rollup groups by. One place, read by the rollup and the dashboards.
CREATE OR REPLACE FUNCTION telemetry_key AS (kind, data) -> multiIf(
  kind = 'connection.transition', concat(JSONExtractString(data, 'connection'), ':', JSONExtractString(data, 'to'), ':', JSONExtractString(data, 'reason')),
  kind = 'upgrade.problem', concat(JSONExtractString(data, 'check'), ':', JSONExtractString(data, 'module'), ':', JSONExtractString(data, 'subject'), ':', JSONExtractString(data, 'run_end')),
  kind = 'update.outcome', concat(JSONExtractString(data, 'outcome'), ':', JSONExtractString(data, 'failed_step')),
  '');

-- The bucket bounds of the hourly kinds (core/src/kinds/telemetry.ts MS_BUCKETS and S_BUCKETS) and a quantile over summed
-- bucket counts: the upper bound of the bucket it falls in (NULL past the last bound, or with no counts).
CREATE OR REPLACE FUNCTION telemetry_ms_buckets AS () -> [100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000];
CREATE OR REPLACE FUNCTION telemetry_s_buckets AS () -> [10, 30, 60, 120, 300, 600, 1200, 1800, 3600];
CREATE OR REPLACE FUNCTION telemetry_quantile AS (counts, bounds, q) ->
  if(arraySum(counts) = 0, NULL, arrayElementOrNull(bounds, arrayFirstIndex(x -> x >= q * arraySum(counts), arrayCumSum(counts))));

-- Readers' views: deduped raw events, and each install's latest environment.
CREATE OR REPLACE VIEW telemetry.events_v AS SELECT * FROM telemetry.events FINAL;

CREATE OR REPLACE VIEW telemetry.installs_v AS
SELECT
  r.install_id AS install_id,
  r.release AS release,
  r.os AS os,
  r.os_major AS os_major,
  r.arch AS arch,
  r.host_kind AS host_kind,
  r.exposure AS exposure,
  f.first_day AS first_day,
  r.last_received AS last_received
FROM (
  SELECT install_id, argMax(release, sent_at) AS release, argMax(os, sent_at) AS os, argMax(os_major, sent_at) AS os_major,
    argMax(arch, sent_at) AS arch, argMax(host_kind, sent_at) AS host_kind, argMax(exposure, sent_at) AS exposure, max(received_at) AS last_received
  FROM telemetry.receipts FINAL GROUP BY install_id
) AS r
LEFT JOIN (SELECT install_id, min(day) AS first_day FROM telemetry.first_seen GROUP BY install_id) AS f ON f.install_id = r.install_id;

-- The hourly recompute of the last 31 closed days, the whole window the ingest accepts (late, backlog and resent events). `SYSTEM REFRESH VIEW` runs one now.
DROP VIEW IF EXISTS telemetry.daily_events_refresh;
CREATE MATERIALIZED VIEW telemetry.daily_events_refresh REFRESH EVERY 1 HOUR APPEND TO telemetry.daily_events AS
SELECT toDate(at) AS day, install_id, kind, release, telemetry_key(kind, data) AS key, toUInt32(count()) AS n, now() AS computed_at
FROM telemetry.events FINAL
WHERE at >= toStartOfDay(now() - INTERVAL 31 DAY) AND at < toStartOfDay(now())
GROUP BY day, install_id, kind, release, key;

DROP VIEW IF EXISTS telemetry.daily_active_refresh;
CREATE MATERIALIZED VIEW telemetry.daily_active_refresh REFRESH EVERY 1 HOUR APPEND TO telemetry.daily_active AS
SELECT toDate(JSONExtractString(e.data, 'day')) AS day, e.install_id AS install_id, argMax(e.release, e.at) AS release,
  any(r.os) AS os, any(r.host_kind) AS host_kind, any(r.exposure) AS exposure, now() AS computed_at
FROM telemetry.events AS e FINAL
LEFT JOIN (
  SELECT install_id, argMax(os, sent_at) AS os, argMax(host_kind, sent_at) AS host_kind, argMax(exposure, sent_at) AS exposure
  FROM telemetry.receipts GROUP BY install_id
) AS r ON r.install_id = e.install_id
WHERE e.kind IN ('usage.daily', 'host.daily') AND e.at >= now() - INTERVAL 33 DAY
  AND toDate(JSONExtractString(e.data, 'day')) >= today() - 31 AND toDate(JSONExtractString(e.data, 'day')) < today()
GROUP BY day, install_id;

DROP VIEW IF EXISTS telemetry.first_seen_refresh;
CREATE MATERIALIZED VIEW telemetry.first_seen_refresh REFRESH EVERY 1 HOUR APPEND TO telemetry.first_seen AS
SELECT install_id, min(toDate(at)) AS day FROM telemetry.events WHERE at >= now() - INTERVAL 32 DAY GROUP BY install_id;
