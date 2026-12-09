# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# The release builds this image from core/modules/monitoring/grafana (release-core.yml `monitoring-grafana`), as it does Prometheus and Alertmanager.
FROM grafana/grafana:13.4.0@sha256:0dcf4655bb133fe9f477dadc16c89b28d3da234b4598221ea693c391ac0d68b2

# Upgrade every package from the v3.24 repositories (the base predates the zlib and openssl rebuilds). Its own plain RUN step: image-scan's apk exception matches its leading words.
USER root
# Keyed to the fixed version so raising it rebuilds this layer: Docker reuses an unchanged `RUN apk upgrade` from an earlier build, which would skip the upgrade.
RUN echo 'openssl runtime: 3.5.10-r0'
RUN apk upgrade --no-cache
RUN apk add --no-cache 'zlib>=1.4-r0' 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0'
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
