# Genesys Cloud S3: input and mirrored transcription outputs

## Approved input example

The provided example is a *single conversation folder*:
```
s3://external-genesys-cloud-2/
  f075b438-943c-489a-8749-8a2cc477617d/
    year=2026/month=11/day=11/hour=0/
      conversation_id=05f0c788-457d-4e17-bcdc-e8c52d0a2e12/
```
Use the **tenant folder** as the configured input prefix, not the individual
conversation folder. The S3 scanner recursively lists keys beneath it, across
all years, dates, hours and conversations, including paginated listings.

```
S3 input:  s3://external-genesys-cloud-2/f075b438-943c-489a-8749-8a2cc477617d/
S3 output: s3://external-genesys-cloud-2/audiotranscription outputs/
```

The output master prefix uses a space, as requested. S3 permits spaces in
object keys and the Configuration UI now accepts this exact path.

## Output example

For a recording in that conversation folder, files are written to:
```
s3://external-genesys-cloud-2/
  audiotranscription outputs/
    f075b438-943c-489a-8749-8a2cc477617d/
      year=2026/month=11/day=11/hour=0/
        conversation_id=05f0c788-457d-4e17-bcdc-e8c52d0a2e12/
          run-<stable-recording-hash>/
            _transcribe_jobs/<aws-job-name>.json
            Full_Transcript/transcript.json
            Full_Transcript/transcript.txt
            CRM_Summary/summary.json
            Machine_Data/interaction_metadata.json
            Machine_Data/universal_intelligence.json
            Machine_Data/timeline_metrics.json
            Machine_Data/acoustic_evidence.json
            Machine_Data/evidence_provenance.json
            manifest.json
```
A failing recording gets a `failure.json` in that run folder instead of
a successful manifest. Repeated scans check the manifest/failure marker so
they do not repeatedly transcribe the same unchanged recording.

The hierarchy is taken from the **S3 object key**, not the last-modified time
or a guessed interaction date. The `conversation_id=...` directory name is
recognized as the interaction ID even when the filename is not a UUID.
Additional folders under the source root are mirrored as provided.

## S3 object type check

The screenshot supplied with this path appears to show two JSON objects.
The current Amazon Transcribe batch pipeline requires a real audio object
such as `.wav`, `.mp3`, `.m4a`, `.ogg`, or `.flac`. It does not turn
arbitrary Genesys JSON exports into audio.

The scanner counts supported audio files and unsupported JSON/other files.
If only JSON is detected in a scan segment, Operations & Health displays an
attention notice and a diagnostic event `S3_NO_SUPPORTED_AUDIO`.

Do not enable high-volume scanning until the expected object type and approved
Transcribe input media are confirmed. If these JSON files are transcript or
recording metadata, a sample schema is needed before implementing a
schema-correct JSON ingestion adapter.

## Access and activation

- Both S3 prefixes reside in `external-genesys-cloud-2`. The Genesys
  EKS IRSA role needs `s3:ListBucket` with the input prefix,
  `s3:GetObject` on recordings/metadata, and `s3:PutObject` on the
  output master prefix. Batch Transcribe also needs permissions to read source
  media and write job JSON. If the bucket belongs to a different AWS account,
  its bucket policy and any KMS key policy must grant cross-account access.
- Verify S3 bucket region against `AWS_REGION=eu-west-1` and Amazon Transcribe
  requirements before launching jobs.
- Keep `S3_PROCESS_ENABLED=false` in Helm until the centrally managed
  Configuration screen has tested access and enabled unattended scanning.
- `S3_SCAN_MAX_KEYS=2500` bounds each scan segment. When there are more keys,
  a continuation token rotates to the next page in subsequent scans.
- Helm input and output paths act as safe defaults for manual transcription
  while no SSM settings have yet been saved. Once SSM settings exist, those
  centrally saved settings take precedence.
