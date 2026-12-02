{{- define "aidenhq.labels" -}}
{{- $root := index . 0 -}}{{- $component := index . 1 -}}
app.kubernetes.io/name: aidenhq
app.kubernetes.io/instance: {{ $root.Release.Name }}
app.kubernetes.io/component: {{ $component }}
aidenhq.ai/module: core
aidenhq.ai/service: {{ $component }}
{{- range $k, $v := $root.Values.extraLabels }}
{{ $k }}: {{ $v | replace "{service}" $component | quote }}
{{- end }}
{{- end -}}
{{- define "aidenhq.selector" -}}
app.kubernetes.io/instance: {{ index . 0 }}
app.kubernetes.io/component: {{ index . 1 }}
{{- end -}}
{{- /* The instance's one ReadWriteOnce volume: every pod that mounts it runs on the kernel's node. */ -}}
{{- define "aidenhq.withKernel" -}}
affinity:
  podAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - topologyKey: kubernetes.io/hostname
        labelSelector:
          matchLabels:
            app.kubernetes.io/instance: {{ . }}
            app.kubernetes.io/component: kernel
{{- end -}}
{{- define "aidenhq.runtimeItem" -}}
- secret:
    name: {{ index . 0 }}
    optional: true
    items:
      - { key: {{ index . 1 }}, path: {{ index . 1 }} }
{{- end -}}
{{- /* Each app's door host: apps.host, else aidenapp-<handle>--{app}.<rest> from a domain aiden-<handle>.<rest>. "--" separates the handle from the app, so a handle never has one. */ -}}
{{- define "aidenhq.appsHost" -}}
{{- if .Values.apps.host -}}{{ .Values.apps.host }}
{{- else if regexMatch "^aiden-[a-z0-9-]+\\.[a-z0-9.-]+$" .Values.domain -}}
{{- $handle := regexReplaceAll "^aiden-([a-z0-9-]+)\\..*$" .Values.domain "${1}" -}}
{{- if contains "--" $handle }}{{ fail "the domain's handle may not contain --" }}{{ end -}}
aidenapp-{{ $handle }}--{app}.{{ regexReplaceAll "^aiden-[a-z0-9-]+\\." .Values.domain "" }}
{{- end -}}
{{- end -}}
{{- /* A placement group's node selector as one JSON object: its ComputeClass (GKE) merged under its own nodeSelector. */ -}}
{{- /* The kernel's unauthenticated metrics port: values `metrics.enabled`, else on exactly when the chart installs its policies. */ -}}
{{- define "aidenhq.metrics" -}}
{{- $on := (.Values.metrics | default dict).enabled }}
{{- if kindIs "bool" $on }}{{ $on }}{{ else }}{{ .Values.networkPolicies.enabled }}{{ end -}}
{{- end -}}
{{- define "aidenhq.selector.json" -}}
{{- $g := . | default dict }}{{- $class := $g.computeClass | default "" }}
{{ merge (dict) ($g.nodeSelector | default dict) (ternary (dict "cloud.google.com/compute-class" $class) (dict) (ne $class "")) | toJson }}
{{- end -}}
{{- /* Where the core and trusted pods run (values `core`): nothing set, the cluster's default. */ -}}
{{- define "aidenhq.placement" -}}
{{- $sel := include "aidenhq.selector.json" .Values.core | fromJson }}
{{- with $sel }}
nodeSelector: {{ . | toJson }}
{{- end }}
{{- with (.Values.core | default dict).tolerations }}
tolerations: {{ . | toJson }}
{{- end }}
{{- end -}}
