# Alertmanager with its config baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# v0.35.1 (2026-11-24); v0.35.0 was the security exception for GO-2026-6865 (klauspost/compress v1.20.3).
FROM prom/alertmanager:v0.35.1@sha256:4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36
# no-package-manager: busybox-based upstream image, nothing to upgrade
COPY alertmanager.yml /etc/alertmanager/
