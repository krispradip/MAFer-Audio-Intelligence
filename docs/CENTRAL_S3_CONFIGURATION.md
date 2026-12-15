# Shared S3 configuration on corporate EKS

## What changed

The platform starts without S3 and no longer stores S3 paths in browser localStorage. The Configuration tab centrally saves input URI, output URI and the unattended-scanning flag to AWS Systems Manager Parameter Store (SSM), using the existing IRSA-backed workload role. It never stores AWS access keys in the UI, browser or GitHub.

Operations & Health and Configuration both read the same SSM state. The EKS service polls for updated configuration every 15 seconds; calls to the APIs re-read it on a short cache. When the administrator saves a new configuration, the current pod updates immediately. Other replicas pick it up on the next poll. Background scanning is disabled until explicitly enabled with both valid paths. Local folder selection and downloads remain browser-local as intended; **S3 paths are globally shared**.

## Corporate Helm values: append these to `common-app.env`

```yaml
    - name: STORAGE_SSM_PARAMETER_NAME
      value: "/maf/grid2-dev/genesys-transcription-service/storage"
    - name: CONFIG_ADMIN_TOKEN
      value: "vault:secret/data/grid2-dev/genesys-transcription-service/config#CONFIG_ADMIN_TOKEN"
```

The Vault token is solely for authorization of shared settings changes and must be generated/managed by DevOps; it is NOT the shared APIM credential. It is entered only into the Configuration screen's administrator field, held in page memory, and never stored in localStorage. Until corporate SSO/RBAC is integrated, use this protected configuration gate with an authenticated HTTPS ingress. Never paste the administrator token itself into GitHub.

Keep the existing `TRANSCRIPTION_PROVIDER=amazon`, `ANALYSIS_PROVIDER=enterprise`, `ANALYSIS_MODEL=gpt-4o`, APIM endpoint and the DevOps-approved shared MAFerLens APIM Vault binding. APIM must be present for analysis, but neither APIM nor S3 readiness blocks app startup.

Leave `S3_INPUT_BUCKET` and `S3_OUTPUT_BUCKET` blank and `S3_PROCESS_ENABLED=false` in Helm. The shared persisted settings are authoritative once `STORAGE_SSM_PARAMETER_NAME` is configured. No redeployment is required when the administrator adds an S3 path later.

Optional stricter path restrictions: configure `S3_ALLOWED_INPUT_BUCKETS`, `S3_ALLOWED_OUTPUT_BUCKETS`, `S3_ALLOWED_INPUT_PREFIXES`, `S3_ALLOWED_OUTPUT_PREFIXES` in Helm after the approved bucket scopes are known. When these are set, attempts to save out-of-scope paths return 403; AWS IAM permissions always remain the primary access control.

## DevOps IAM role change (one time)

Attach an IAM statement to the **existing** IRSA role `genesys-transcription-service-eks-grid2-dev`, allowing exactly these actions on exactly one SSM parameter:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GenesysTranscriptionStorageConfiguration",
      "Effect": "Allow",
      "Action": ["ssm:GetParameter", "ssm:PutParameter"],
      "Resource": "arn:aws:ssm:eu-west-1:101800463885:parameter/maf/grid2-dev/genesys-transcription-service/storage"
    }
  ]
}
```

The service automatically creates the non-secret String parameter on the first successful administrator Save. No S3 bucket is needed to create or read the SSM parameter. IAM permissions for Amazon Transcribe, S3 and KMS remain independently scoped by DevOps.

## Runtime behavior

- `GET /readyz`: HTTP 200 when the application serves traffic, regardless of optional storage/provider configuration.
- `GET /api/config`: Shared S3 storage settings, provider names and configuration-store status.
- `GET /api/diagnostics`: App status, IAM, S3, Amazon Transcribe, APIM readiness, central-store state and scanner status; no credentials exposed.
- `GET /api/operations`: Current scanner queue state and effective storage/provider status.
- `GET /api/storage/settings`: Read the globally saved S3 configuration.
- `POST /api/storage/settings`: Save globally, requiring `Authorization: Bearer <CONFIG_ADMIN_TOKEN>`.
- `POST /api/storage/test`: Test entered S3 locations using IRSA, with the same administrator authorization. This checks ListObjects access only; it does not verify writes or Amazon Transcribe jobs.
- `POST /api/transcribe` and `POST /api/publish`: Use effective centralized bucket/prefix configuration; browser overrides are no longer accepted.

The Configuration UI shows when SSM is not configured or cannot be reached and prevents claiming that Save succeeded. The Operations & Health screen now reports independent provider statuses rather than incorrectly calling the whole service unavailable when S3 is blank.

## Security and production checks

Admin write access should move to corporate SSO/RBAC when that functionality is available; a Vault-backed administrator token is a secure, limited dev-stage gate, not a substitute for full identity governance. Ensure the internal ingress enforces approved authentication; the existing application does not yet implement corporate SSO. Do not upload real customer recordings before the approved security/retention review.

Test with synthetic data first. Verify the SSM IAM role works from a pod, Vault resolves both the reused APIM key and the separate admin token, S3 List/Put/Get/Delete/KMS grants are correct, and Amazon Transcribe can read the input bucket and write output. No test run here verifies live corporate IAM or vendor connectivity.
