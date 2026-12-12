# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# The release builds this image from core/modules/monitoring/grafana (release-core.yml `monitoring-grafana`), as it does Prometheus.
FROM grafana/grafana:13.4.0@sha256:0dcf4655bb133fe9f477dadc16c89b28d3da234b4598221ea693c391ac0d68b2

# The distro's security upgrade, at build time (no per-package pins or floors): every package from the base's Alpine repositories. Its own plain RUN step: image-scan's apk exception matches its leading words.
USER root
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache

# Its bundled Tempo datasource plugin carries github.com/grafana/tempo <2.10.3, and monitoring provisions only Prometheus.
RUN rm -rf /usr/share/grafana/data/plugins-bundled/tempo
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
