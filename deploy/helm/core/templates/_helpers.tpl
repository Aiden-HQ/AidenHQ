{{- define "core.labels" -}}
app.kubernetes.io/name: aidenhq
app.kubernetes.io/instance: {{ .Release.Name }}
aidenhq.ai/handle: {{ .Values.handle | quote }}
{{- end -}}
{{- define "core.host" -}}{{ .Values.handle }}.{{ .Values.domain }}{{- end -}}
