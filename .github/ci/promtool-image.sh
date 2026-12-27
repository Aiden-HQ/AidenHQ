#!/usr/bin/env bash
# The promtool the monitoring rules are checked with (ci.yml `policy`): the official prom/prometheus image for the version
# core/modules/monitoring/prometheus/Dockerfile builds from source. Dated by the pins check; ci.yml reads it from the commit
# a change is based on, never the PR head.
PROMTOOL_IMAGE="prom/prometheus:v3.17.0@sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c"
