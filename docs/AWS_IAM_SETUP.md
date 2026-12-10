# AWS Transcribe IAM access - GenesysTransciptionService (EKS)

**There is no Amazon Transcribe API key.** The application invokes the AWS service using SigV4-signed SDK requests under the EKS workload IAM role. This is AWS IAM authorization (Pod Identity or IRSA), not Kubernetes Role/RoleBinding RBAC.

## The real service calls
- src/aws-transcribe.js calls StartTranscriptionJobCommand and GetTranscriptionJobCommand.
- S3Client stages and reads audio, reads result JSON, and writes output artifacts.
- src/aws-role.js explicitly selects role credentials from EKS Pod Identity or IRSA.
- Static AWS access keys, shared profiles, missing/ambiguous workload identity and EC2-node-role fallback are disallowed.

## DevOps checklist
1. Create/associate a least-privilege IAM role with Kubernetes ServiceAccount **mafer-audio-intelligence**, in the approved namespace.
2. Pick **one** enterprise-supported mechanism:
   - EKS Pod Identity: associate role with ServiceAccount (and enable Pod Identity Agent). EKS injects AWS_CONTAINER_CREDENTIALS_FULL_URI and AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE.
   - IRSA: configure EKS OIDC trust and add the approved eks.amazonaws.com/role-arn annotation to ServiceAccount. EKS injects AWS_ROLE_ARN and AWS_WEB_IDENTITY_TOKEN_FILE.
3. Authorize exact service operations and resources:
   - transcribe:StartTranscriptionJob and transcribe:GetTranscriptionJob.
   - s3:ListBucket (input/output buckets) and s3:GetObject (approved source/output prefixes).
   - s3:PutObject (manual staging, Transcribe output and processed output).
   - s3:DeleteObject for temporary staging, if manual upload enabled.
   - KMS key permissions where relevant (kms:Decrypt, kms:Encrypt, kms:GenerateDataKey).
   Scope permissions to approved resource ARNs and conditions wherever supported.
4. Confirm Amazon Transcribe itself can read the S3 source and write to the S3 result prefix (bucket policy, region, KMS and cross-account rules). EKS S3 list access alone does not prove this.
5. Configure AWS_REGION, S3_INPUT_BUCKET, S3_OUTPUT_BUCKET and prefixes; permit required AWS endpoint/network access.
6. Do not inject AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_PROFILE or AWS_SHARED_CREDENTIALS_FILE. No Transcribe secret is required in Vault.
7. The enterprise LLM APIM key **is different**, and remains supplied from corporate Vault.

## EKS validation
- GET /readyz: awsIamConfigured true and awsAuthMode irsa or eks_pod_identity. This is configuration readiness, not a live vendor connection check.
- GET /api/connections/health: perform actual role-signed S3 ListObjectsV2 operations. Transcribe is only configured_not_tested.
- Run a permitted non-customer audio file end-to-end: StartTranscriptionJob, GetTranscriptionJob, S3 result read and output publication, then inspect Transcribe job status/CloudTrail. This is the actual permission and processing test.

The deployment YAML is a template. DevOps must supply their approved role binding, namespace, bucket policies and network access. No live corporate EKS/IAM/Transcribe test was performed from this source repository.
