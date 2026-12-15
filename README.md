# MAFer Audio Intelligence — Corporate EKS Build

**Source branch: corporate/eks-audio-intelligence**

This is the **corporate Node.js/EKS source code**, adapted from the personal audio intelligence prototype using the actual MAFerLens Node.js 24/distroless Docker and server pattern. This application is independently deployed and does not modify MAFerLens.

**Status: EKS integration candidate. Not approved production.** Corporate security, IAM, authentication, performance, S3/Transcribe and APIM connectivity tests are mandatory before customer recordings.

## Runtime

- Node.js 24 server: src/server.js, port 8080.
- Dockerfile: Node 24 Alpine build/verification and distroless Node 24 Debian 13 non-root final image.
- Amazon Transcribe batch with speaker diarization and real timestamps, through AWS SDK v3 (src/aws-transcribe.js).
- Corporate Azure OpenAI/Foundry through approved APIM and Vault-injected secret (src/enterprise-ai.js), based on the MAFerLens enterprise AI adapter.
- Background S3 scanner/processor (src/s3-processor.js) continues processing without an open browser.
- Manual upload: one click runs transcription, conservative speaker identification, AI intelligence and S3 publication (src/publish.js).
- Existing frontend pages under public/ are served by the Node app, **not Cloudflare**.

## Corporate deployment steps

1. Download this branch and upload its **extracted folder structure** into a dedicated corporate GitHub application/repository, separate from MAFerLens.
2. Corporate deployment uses the existing `charts/grid2-dev/grid/genesys-transcription-service/values-grid2-dev.yaml` chart, not the illustrative `deploy/eks.example.yaml`. Add `STORAGE_SSM_PARAMETER_NAME` and the Vault-backed `CONFIG_ADMIN_TOKEN` (see [central storage setup](docs/CENTRAL_S3_CONFIGURATION.md)); no S3 bucket is needed to start.
3. Configure an independent EKS ServiceAccount with an approved **Pod Identity or IRSA** role; never place static AWS access keys in source, environment templates or the UI. See [DevOps AWS role setup](docs/AWS_IAM_SETUP.md). The app explicitly selects IAM role credentials and fails closed without identity or when static keys are present.
4. Authorize least-privilege S3 List/Get/Put/Head for approved input/output prefixes, Delete for temporary staging audio, Amazon Transcribe Start/Get, and KMS access when applicable. Verify the Transcribe service can read input and write its output to S3.
5. Inject ENTERPRISE_AI_API_KEY through Vault or an approved Kubernetes secret integration. ENTERPRISE_AI_ENDPOINT remains a non-secret runtime setting.
6. Provision the standard corporate internal-only ingress with TLS, authentication, networking and approved outbound paths. Set PUBLIC_ORIGIN to the full corporate HTTPS origin. **No SSO or RBAC middleware has been implemented in this application.**
7. Test in EKS dev with approved synthetic/anonymized audio. The corporate pipeline should generate and commit a reviewed package-lock.json and then use npm ci for reproducible builds.

The app adopts MAFerLens's deployment convention but must use its **own** ingress hostname, service account, storage, and release lifecycle. The existing MAFerLens APIM secret may be reused only under the explicit DevOps approval already granted; AWS Transcribe remains on IRSA.

## Genesys Cloud S3 folder structure

The approved example input source is the Genesys Cloud tenant root
`s3://external-genesys-cloud-2/f075b438-943c-489a-8749-8a2cc477617d/`.
The output master prefix is `s3://external-genesys-cloud-2/audiotranscription outputs/`.
The scanner walks nested year/month/day/hour/conversation_id folders and mirrors
the full source hierarchy under the output master. S3 listings are paginated
across scans. Native `.opus` recordings are recognized and paired with their
`*.opus_metadata.json` companions. Amazon Transcribe receives an Ogg-compatible
temporary copy when the original Opus media has an Ogg container; the original
Genesys file is never modified. Unsupported JSON/other objects are not counted
as audio. If the file is raw/encrypted Opus rather than Ogg Opus, it is flagged
for conversion/decryption before transcription.

See [Genesys S3 layout and access requirements](docs/GENESYS_S3_LAYOUT.md)
for exact media/container validation, metadata matching, and required S3
copy/delete permissions.

## Optional S3 storage and local testing

S3 must **not** be a prerequisite for the UI or API to start. Leave `S3_PROCESS_ENABLED=false` and `S3_INPUT_BUCKET` / `S3_OUTPUT_BUCKET` empty until DevOps supplies approved buckets. `/readyz` stays HTTP 200, while its `transcriptionConfigured` and `s3Configured` fields remain false. `/api/connections/health` still reports missing S3 or unavailable IAM access: that endpoint tests the optional S3 integration, not process readiness.

The Configuration page offers manual uploads, browser-selected local input/output folders and JSON downloads. S3 input/output paths and the unattended-scanning toggle are **saved centrally in AWS SSM Parameter Store**, using the existing EKS IAM role. Every instance and user reads the same saved values; backend processing never accepts browser-provided S3 overrides. Saving and testing configuration require a separate Vault-backed administrator token until corporate SSO/RBAC is integrated. Browser folder scanning still runs only while the desktop page is open; local-folder preferences remain browser-local.

**Important:** Amazon Transcribe **batch** still requires a valid S3 source. With no S3, the app/UI can run, existing transcript-based AI analysis APIs can run when APIM is available, and local output settings can be selected, but uploading audio to the batch transcription endpoint returns a truthful configuration error. Fully S3-free audio transcription would require a distinct Amazon Transcribe Streaming adapter and compatible audio formats; it is not implemented in this branch. Do not claim end-to-end audio processing is tested until the chosen route succeeds.

Central SSM settings control whether the background scanner is enabled; leave `S3_PROCESS_ENABLED=false` in Helm as the default. Missing S3 paths never crash the application. See [Central S3 Configuration](docs/CENTRAL_S3_CONFIGURATION.md) for IAM and Vault permissions. Keep the corporate IAM role and approved shared MAFerLens APIM credential protected and enforce ingress authentication before customer-data testing.

## Environment configuration

Core variables are represented in deploy/eks.example.yaml:

- PORT = 8080
- PUBLIC_ORIGIN = corporate HTTPS origin
- AWS_REGION = approved AWS region
- EKS role credentials = injected automatically through Pod Identity or IRSA, with no AWS Transcribe key
- TRANSCRIPTION_PROVIDER = amazon
- ANALYSIS_PROVIDER = enterprise
- ANALYSIS_MODEL = approved deployment, e.g. gpt-4o
- ENTERPRISE_AI_ENDPOINT = approved APIM HTTPS Chat Completions URL
- ENTERPRISE_AI_API_KEY = secret injected at runtime
- S3_INPUT_BUCKET / S3_INPUT_PREFIX (default optional EKS paths)
- S3_OUTPUT_BUCKET / S3_OUTPUT_PREFIX (default optional EKS paths)
- S3_ALLOWED_INPUT_BUCKETS / S3_ALLOWED_OUTPUT_BUCKETS (comma-separated DevOps-approved bucket scopes for UI-entered paths; defaults to S3_INPUT_BUCKET/S3_OUTPUT_BUCKET when set)
- S3_ALLOWED_INPUT_PREFIXES / S3_ALLOWED_OUTPUT_PREFIXES (optional comma-separated allowed prefix roots; otherwise the default input/output prefix applies)
- S3_PROCESS_ENABLED = false (safe Helm fallback; central setting controls scanning)
- STORAGE_SSM_PARAMETER_NAME = /maf/grid2-dev/genesys-transcription-service/storage
- CONFIG_ADMIN_TOKEN = Vault-backed administrator config-write token; never a literal secret in YAML
- S3_SCAN_INTERVAL_SECONDS = 90
- S3_MAX_BATCH = 3
- TRANSCRIBE_LANGUAGE_MODE = auto or multi (confirm country/language combinations)
- MAX_SPEAKERS = 5
- S3_KMS_KEY_ID = optional corporate KMS key

The Configuration page **edits centrally persisted non-secret S3 paths and automatic-scan settings**. The backend authenticates administrator writes, persists values in SSM, and refreshes EKS scanner configuration without a Docker rebuild. Operations & Health reads the same effective configuration and reports missing dependencies separately. AWS IAM and enterprise APIM credentials remain server-side.

## Operations & Health diagnostics

The Operations & Health screen now shows a clearly labeled status badge (Failure detected, Attention / not verified, or No detected issues) and a list of recent sanitized operational events. API errors, connection-test failures, SSM failures and scanner failures produce timestamped, categorized entries. This is not a continuous third-party service health check: a provider can show Configured but not tested until a real operation succeeds.

The backend keeps up to `DIAGNOSTIC_LOG_MAX_EVENTS` recent events (default 150) in bounded **per-pod memory** for the UI and simultaneously emits structured JSON event records to Kubernetes logs. Pod restarts clear the in-memory list. The events never intentionally contain audio, transcript text, interaction IDs, S3 object keys or secret values. Use corporate Kubernetes log aggregation for durable, cross-pod history and retention.

The application continues starting when S3 is missing; missing optional S3 is an Attention notice, not a process readiness failure. The current MAFerLens APIM key and model settings remain unchanged.

## Build and validation

~~~sh
npm install
npm run check:eks
npm test
docker build -t mafer-audio-intelligence:eks .
~~~

The corporate image copies worker.mjs as an internal API module only. It does not run Wrangler or Cloudflare Workers.

## Health and API endpoints

- GET /api/livez — liveness probe
- GET /readyz — application-process readiness (HTTP 200 even if optional S3/IAM/APIM settings are absent); JSON reports each integration's configuration separately. This is **not** live vendor-connection verification
- GET /api/health — configured provider names and model IDs
- GET /api/config — effective S3/provider settings, no secrets
- GET /api/operations — S3 scanner status, centrally saved storage state and provider configuration (scanner counters are per-pod)
- GET /api/connections/health — IAM-authenticated S3 list-access check, with safe auth mode; **not** a live Transcribe/APIM test
- GET /api/diagnostics — combined health of app, storage store, IAM, Transcribe, APIM and S3 scanner; includes bounded sanitized recent error/warning events, counts and an overall state badge
- GET /api/storage/settings — globally saved storage settings
- POST /api/storage/settings — authorized save to AWS SSM Parameter Store
- POST /api/storage/test — admin-authorized S3 IAM list-access check (no write or Transcribe job)
- POST /api/transcribe — upload audio; Amazon Transcribe batch
- POST /api/identify-speakers — evidence-linked, unverified candidate roles
- POST /api/analyze — transcript-grounded universal interaction intelligence
- POST /api/publish — manual analyzed package to corporate S3

All interfaces must be behind authenticated internal ingress. There is no integrated corporate SSO in this source package.

## Universal S3 output

The EKS scanner reads files from the configured input prefix. Genesys metadata can be provided by an adjacent sidecar file (<audio-filename-stem>.metadata.json or <audio-filename-stem>.json). BU may also be derived from a trusted BU-labelled input key. **Missing BU/agent/market values remain unassigned, not guessed.**

Output paths:

~~~text
<S3_OUTPUT_PREFIX>/BU/Brand/Market/YYYY/MM/DD/InteractionID/run-<fingerprint>/
  Full_Transcript/transcript.json
  Full_Transcript/transcript.txt
  CRM_Summary/summary.json
  Machine_Data/interaction_metadata.json
  Machine_Data/universal_intelligence.json
  Machine_Data/timeline_metrics.json
  Machine_Data/acoustic_evidence.json
  Machine_Data/evidence_provenance.json
  manifest.json
~~~

The manifest is written last. COMPLETE marks the package ready for BU-specific QA consumers. Unclear diarized speaker roles produce NEEDS_SPEAKER_REVIEW, not a falsely verified agent/customer mapping. The model outputs no QA scores. Failed S3 items generate durable failure markers under <S3_OUTPUT_PREFIX>/_failures/ and do not repeatedly trigger paid requests on every scan. Removing a failure marker after investigation permits retry.

Timestamp-based talk ratios, gaps and overlap intervals are provisional derived metrics, not verified waveform evidence. Acoustic evidence is NOT_PROCESSED until an actual signal analyzer is added. CRM actions and policy compliance are not inferred as externally verified facts from audio alone.

## Limits and pending production readiness

- One EKS scanner replica only. Production-scale concurrency requires SQS/distributed job coordination and durable centralized job-status storage.
- Current Operations counters exist per pod and reset on restart. S3 manifests remain durable.
- Speaker-review workflows require an administrative review/resume implementation before full unattended completion can be guaranteed.
- Manual Amazon Transcribe batch requests may run longer than standard ingress idle timeouts; validate with IT. The background S3 pipeline is the preferred operating mode.
- APIM model output, Arabic/English switching, transcription quotas, S3 regional support, folder authorization, encryption, scanning throughput, and actual AWS IAM must be validated in corporate EKS.
- MAFerLens consumption of the richer versioned metadata is a **separate application update**, not implemented in this repository.
- No customer PII/call recordings should be uploaded before corporate security, retention and access approvals.

## Personal POC stays separate

The personal GitHub main branch remains the Cloudflare/Gemini prototype. **Do not merge personal Wrangler/Cloudflare configuration into the corporate deployment.** This dedicated branch is the corporate EKS package.
