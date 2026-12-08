# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# The release builds this image from core/modules/monitoring/grafana (release-core.yml `monitoring-grafana`), as it does Prometheus and Alertmanager.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101

# Upgrade every package from the v3.24 repositories (the base predates the zlib and openssl rebuilds). Its own plain RUN step: image-scan's apk exception matches its leading words.
USER root
# Keyed to the fixed version so raising it rebuilds this layer: Docker reuses an unchanged `RUN apk upgrade` from an earlier build, which would skip the upgrade.
RUN echo 'openssl runtime: 3.5.10-r0'
RUN apk upgrade --no-cache && apk add --no-cache 'zlib>=1.4-r0' 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0'
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
