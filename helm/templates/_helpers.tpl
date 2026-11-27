{{/* vim: set filetype=mustache: */}}
{{/*
Expand the name of the chart.
*/}}
{{- define "openbalena.name" -}}
  {{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "openbalena.fullname" -}}
  {{- if .Values.fullnameOverride }}
    {{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
  {{- else }}
    {{- $name := default .Chart.Name .Values.nameOverride }}
    {{- if contains $name .Release.Name }}
      {{- .Release.Name | trunc 63 | trimSuffix "-" }}
    {{- else }}
      {{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
    {{- end }}
  {{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "openbalena.chart" -}}
  {{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "openbalena.labels" -}}
helm.sh/chart: {{ include "openbalena.chart" . }}
{{ include "openbalena.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "openbalena.selectorLabels" -}}
app.kubernetes.io/name: {{ include "openbalena.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "openbalena.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "openbalena.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Pod annotation that rolls pods whenever the bundled init scripts change.
Hashes only the script contents (not the rendered ConfigMap, whose labels include the
chart version), so a chart version bump alone does not restart api/vpn/registry.
*/}}
{{- define "openbalena.scriptsChecksum" -}}
checksum/scripts: {{ printf "%s\n%s\n%s" (.Files.Get "files/prepare-certs.mjs") (.Files.Get "files/prepare-api-source.mjs") (.Files.Get "files/prepare-vpn-source.mjs") | sha256sum }}
{{- end }}

{{/*
initContainer that writes the /certs layout (ca-bundle.pem, private/{vpn,dhparam,api}.<tld>.*,
private/api.<tld>.kid) expected by open-balena-base's configure-balena.sh. It runs before the
main container starts, replacing postStart symlinks that raced the container entrypoint.
Pair with "openbalena.certs.volumes" and mount the "certs" volume at /certs in the main container.
*/}}
{{- define "openbalena.certs.initContainer" -}}
- name: prepare-certs
  image: {{ .Values.global.initImage.repository }}:{{ .Values.global.initImage.tag }}
  imagePullPolicy: {{ .Values.global.initImage.pullPolicy }}
  command: ["node", "/scripts/prepare-certs.mjs"]
  env:
  - name: TLD
    value: {{ .Values.global.hostname | quote }}
  volumeMounts:
  - name: scripts
    mountPath: /scripts
    readOnly: true
  - name: certs
    mountPath: /certs
  - name: cert-vpn
    mountPath: /secrets/vpn
    readOnly: true
  - name: cert-vpn-dhparams
    mountPath: /secrets/vpn-dhparams
    readOnly: true
  - name: cert-api
    mountPath: /secrets/api
    readOnly: true
{{- end }}

{{- define "openbalena.certs.volumes" -}}
- name: scripts
  configMap:
    name: {{ include "openbalena.fullname" . }}-scripts
- name: certs
  emptyDir:
    medium: Memory
- name: cert-vpn
  secret:
    secretName: openbalena-pki-vpn
- name: cert-vpn-dhparams
  secret:
    secretName: openbalena-vpn-dhparams
- name: cert-api
  secret:
    secretName: openbalena-pki-api
{{- end }}
