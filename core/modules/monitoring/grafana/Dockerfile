# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# The release builds this image from core/modules/monitoring/grafana (release-core.yml `monitoring-grafana`), as it does Prometheus.
# The digest-pinned upstream Grafana image supplies only the Grafana payload, so the final stage runs on a newer Alpine base
# than the upstream image ships. SECURITY_REFRESH busts the upgrade layer weekly. scripts/lint/image-policy.ts requires it
# before the upgrade in the same stage, with no per-package pins or version floors here.
FROM grafana/grafana:13.4.1@sha256:5733544633c2af3000acf7cb689848aaa9a87f8562d15e3f27b3f0f1341263a7 AS upstream

# The upstream image ends as user 472. Monitoring provisions only Prometheus and its dashboards use built-in panels, so
# delete the unused bundled datasource plugins as root before copying the payload out. Keep prometheus exactly as upstream
# ships it: Grafana checks its signed MANIFEST.txt at load, so it must never be rebuilt or replaced here.
USER root
RUN rm -rf \
    /usr/share/grafana/data/plugins-bundled/canvas \
    /usr/share/grafana/data/plugins-bundled/cloudwatch \
    /usr/share/grafana/data/plugins-bundled/elasticsearch \
    /usr/share/grafana/data/plugins-bundled/grafana-azure-monitor-datasource \
    /usr/share/grafana/data/plugins-bundled/grafana-postgresql-datasource \
    /usr/share/grafana/data/plugins-bundled/grafana-pyroscope-datasource \
    /usr/share/grafana/data/plugins-bundled/influxdb \
    /usr/share/grafana/data/plugins-bundled/jaeger \
    /usr/share/grafana/data/plugins-bundled/loki \
    /usr/share/grafana/data/plugins-bundled/mssql \
    /usr/share/grafana/data/plugins-bundled/mysql \
    /usr/share/grafana/data/plugins-bundled/opentsdb \
    /usr/share/grafana/data/plugins-bundled/stackdriver \
    /usr/share/grafana/data/plugins-bundled/tempo \
    /usr/share/grafana/data/plugins-bundled/zipkin

# Grafana ships a glibc compatibility payload on x86_64 only; stage it so arm64 builds, whose upstream image lacks it, copy
# an empty directory instead of failing on a missing path.
RUN set -eux; \
    mkdir -p /glibc/usr; \
    if [ -d /usr/glibc-compat ]; then \
      cp -a /usr/glibc-compat /glibc/usr/; \
      mkdir -p /glibc/lib64; \
      ln -s /usr/glibc-compat/lib/ld-linux-x86-64.so.2 /glibc/lib64/ld-linux-x86-64.so.2; \
    fi

# Alpine 3.25: its main repo carries curl/libcurl 8.24.0-r0; the upstream Grafana 13.4.1 image still builds on Alpine 3.24
# (curl/libcurl 8.23.0-r0). Nothing from the upstream stage's package database is copied out.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache

RUN apk add --no-cache ca-certificates bubblewrap curl tzdata musl-utils

ENV PATH="/usr/share/grafana/bin:$PATH" \
  GF_PATHS_CONFIG="/etc/grafana/grafana.ini" \
  GF_PATHS_DATA="/var/lib/grafana" \
  GF_PATHS_HOME="/usr/share/grafana" \
  GF_PATHS_LOGS="/var/log/grafana" \
  GF_PATHS_PLUGINS="/var/lib/grafana/plugins" \
  GF_PATHS_PROVISIONING="/etc/grafana/provisioning"

WORKDIR /usr/share/grafana

COPY --from=upstream /usr/share/grafana /usr/share/grafana
COPY --from=upstream /etc/grafana /etc/grafana
COPY --from=upstream /run.sh /run.sh
COPY --from=upstream /.grafana-version /.grafana-version
COPY --from=upstream /glibc/ /

COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards

# The upstream image's user and writable directories, with its permissions. The repository COPY above resets the
# provisioning subdirectories to the checkout's mode, so only the directories (never the provisioned files) are widened.
RUN set -eux; \
    adduser -S -u 472 -G root grafana; \
    mkdir -p \
      "$GF_PATHS_HOME/.aws" \
      "$GF_PATHS_PROVISIONING/datasources" \
      "$GF_PATHS_PROVISIONING/dashboards" \
      "$GF_PATHS_PROVISIONING/notifiers" \
      "$GF_PATHS_PROVISIONING/plugins" \
      "$GF_PATHS_PROVISIONING/access-control" \
      "$GF_PATHS_PROVISIONING/alerting" \
      "$GF_PATHS_LOGS" \
      "$GF_PATHS_PLUGINS" \
      "$GF_PATHS_HOME/data/plugins-bundled" \
      "$GF_PATHS_DATA"; \
    chown -R "grafana:root" "$GF_PATHS_DATA" "$GF_PATHS_HOME/.aws" "$GF_PATHS_LOGS" "$GF_PATHS_PLUGINS" "$GF_PATHS_HOME/data/plugins-bundled"; \
    chmod -R 777 "$GF_PATHS_DATA" "$GF_PATHS_HOME/.aws" "$GF_PATHS_LOGS" "$GF_PATHS_PLUGINS" "$GF_PATHS_HOME/data/plugins-bundled"; \
    find "$GF_PATHS_PROVISIONING" -type d -exec chown "grafana:root" {} + -exec chmod 777 {} +

USER 472
EXPOSE 3000
ENTRYPOINT ["/run.sh"]
