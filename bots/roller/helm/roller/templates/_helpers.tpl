{{- define "roller.name" -}}
{{- .Chart.Name }}
{{- end }}

{{- define "roller.fullname" -}}
{{- $name := .Chart.Name }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "roller.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "roller.labels" -}}
helm.sh/chart: {{ include "roller.chart" . }}
{{ include "roller.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "roller.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end }}

{{- define "roller.serviceAccountName" -}}
{{- required "serviceAccount.name is required" .Values.serviceAccount.name }}
{{- end }}

{{- define "roller.runtimeSecretName" -}}
{{- $fullname := include "roller.fullname" . }}
{{- if gt (len $fullname) 55 }}
{{- printf "%s-%s-runtime" ($fullname | trunc 46 | trimSuffix "-") (sha256sum $fullname | trunc 8) }}
{{- else }}
{{- printf "%s-runtime" $fullname }}
{{- end }}
{{- end }}

{{- define "roller.secretStoreName" -}}
{{- $fullname := include "roller.fullname" . }}
{{- if gt (len $fullname) 59 }}
{{- printf "%s-%s-aws" ($fullname | trunc 50 | trimSuffix "-") (sha256sum $fullname | trunc 8) }}
{{- else }}
{{- printf "%s-aws" $fullname }}
{{- end }}
{{- end }}

{{- define "roller.image" -}}
{{- $repository := required "image.repository is required" .Values.image.repository | toString -}}
{{- $tag := required "image.tag is required" .Values.image.tag | toString -}}
{{- printf "%s:%s" $repository $tag }}
{{- end }}

{{- define "roller.stateDirectory" -}}
/repo/state
{{- end }}

{{/*
Bounded to the 63-character DNS label limit; a truncated name embeds a hash of the full one, so
releases sharing a truncated prefix never share a claim.
*/}}
{{- define "roller.stateClaimName" -}}
{{- $fullname := include "roller.fullname" . }}
{{- if gt (len $fullname) 57 }}
{{- printf "%s-%s-state" ($fullname | trunc 48 | trimSuffix "-") (sha256sum $fullname | trunc 8) }}
{{- else }}
{{- printf "%s-state" $fullname }}
{{- end }}
{{- end }}

{{- define "roller.journalRunCapBytes" -}}
{{- $cap := required "state.journalRunCapBytes is required" .Values.state.journalRunCapBytes }}
{{- if not (and (kindIs "string" $cap) (regexMatch "^[1-9][0-9]*$" $cap)) }}
{{- fail "state.journalRunCapBytes must be a quoted whole number of bytes, such as '1073741824'" }}
{{- end }}
{{- $cap }}
{{- end }}
