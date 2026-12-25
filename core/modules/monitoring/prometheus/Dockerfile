# Prometheus with its config baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
FROM prom/prometheus:v3.17.0@sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c
# no-package-manager: busybox-based upstream image, nothing to upgrade
COPY prometheus.yml rules.yml /etc/prometheus/
