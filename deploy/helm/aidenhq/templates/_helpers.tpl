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
