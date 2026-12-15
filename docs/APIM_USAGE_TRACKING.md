# Corporate APIM token attribution for GenesysTransciptionService

## Shared MAFerLens APIM credential

Audio Intelligence uses the existing enterprise APIM Chat Completions endpoint and the same approved APIM secret as MAFerLens.
The previously supplied QA.MAFer.AI corporate Helm configuration uses Vault reference `vault:secret/data/grid2-dev/qamaferai/config#GEMINI_API_KEY` for its APIM credential. Genesys Audio Intelligence reuses this exact existing field by mapping it to its own runtime environment variable `ENTERPRISE_AI_API_KEY`. The value is never stored in GitHub. DevOps approved reuse of the credential; the Genesys workload Vault role must have read access to that existing path. The live Vault contents are not accessible through this source repository.

This is entirely separate from Amazon Transcribe, which authenticates with AWS IAM IRSA.

## Fixed application tags sent with every APIM request

- HTTP header: `x-maf-app-id: genesys-transcription-service`
- HTTP header: `x-maf-ai-operation: speaker-identification` or `interaction-analysis`
- The same `api-key` authentication header as MAFerLens is retained.

These headers use stable, low-cardinality values. No customer, agent, transcript, or conversation identifiers are sent as usage tags.

## Token counts logged by this application

For every HTTP 2xx APIM response, the server emits one JSON application log with event `apim_token_usage`, application, operation, model, and these fields read directly from the returned Chat Completions `usage` object:

- `promptTokens` from `usage.prompt_tokens`
- `completionTokens` from `usage.completion_tokens`
- `totalTokens` from `usage.total_tokens`
- `cachedPromptTokens` from `usage.prompt_tokens_details.cached_tokens` when provided
- `usageReported` marks whether total tokens were actually provided

Unknown counts are **null**, never guessed or treated as zero. The log records usage even when the model returns a truncated response with status 200. No prompts, API keys, transcript text, recording metadata, names, or response bodies are logged.

These are structured pod logs, not durable billing ledgers. The platform observability pipeline must collect and retain them for operational reporting.

## One APIM team action required for central token tracking

Sending a header does not automatically create a new APIM billing or metrics dimension. Ask the APIM team to enable/extend their existing token usage metric policy and capture the application and operation tags, **without replacing existing policy elements**.

Suggested policy fragment for their existing LLM inbound policy (subject to APIM team review):

```xml
<llm-emit-token-metric namespace="maf-llm-usage">
  <dimension name="Application" value='@(context.Request.Headers.GetValueOrDefault("x-maf-app-id", "unattributed"))' />
  <dimension name="Operation" value='@(context.Request.Headers.GetValueOrDefault("x-maf-ai-operation", "unspecified"))' />
</llm-emit-token-metric>
```

This emits per-service token metrics through the approved APIM/Application Insights integration where supported and enabled. The APIM team should test this against their existing policy and dashboards. They should also validate that the gateway preserves the response `usage` fields.

Filter by `Application = genesys-transcription-service` to separate the service from MAFerLens, while continuing to share the same authorized subscription/secret. The application logs provide a secondary source for reconciliation; Azure/provider billing is authoritative for actual costs.

## Corporate GitHub integration

Application source is on the personal repository's `corporate/eks-audio-intelligence` branch until transferred to corporate GitHub.

Replace only the updated files into `customer-care/GenesysTransciptionService/`. No Docker, Helm, IRSA, S3, or AWS Transcribe authentication changes are required just to tag APIM calls. Ensure the existing Helm/Vault binding exposes the approved `ENTERPRISE_AI_API_KEY` to this workload.
