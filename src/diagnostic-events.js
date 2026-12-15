/**
 * Bounded, privacy-safe operational diagnostics for EKS.
 * Events stay in pod memory for UI visibility and are also emitted as structured
 * JSON to stdout/stderr for the organization's log collector.
 * Never store audio, prompts, transcripts, customer identifiers, S3 object keys,
 * credentials, headers or arbitrary upstream error messages here.
 */
const COMPONENTS=new Set(['application','configuration','storage','s3','scanner','aws','transcription','apim','api']);
const LEVELS=new Set(['error','warning','info']);
const CODES={
  STORAGE_SETTINGS_UNAVAILABLE:'Central configuration store cannot be reached. Check SSM permissions and network.',
  STORAGE_SETTINGS_INVALID:'Central configuration could not be parsed or validated.',
  STORAGE_SETTINGS_SAVE_FAILED:'Saving shared storage configuration failed.',
  ADMIN_AUTH_NOT_CONFIGURED:'Administrator write access is not configured in Vault.',
  ADMIN_AUTH_REQUIRED:'Administrator authentication is required to change configuration.',
  ADMIN_AUTH_INVALID:'Administrator authorization failed.',
  S3_CONNECTION_FAILED:'S3 connection check failed. Check IAM, bucket policy and network access.',
  S3_SCANNER_FAILED:'Automatic S3 processing reported a failure.',
  GENESYS_METADATA_MISMATCH:'Genesys metadata does not belong to the selected recording.',
  OPUS_CONTAINER_UNSUPPORTED:'The Opus file is not in a compatible Ogg container or has additional encryption.',
  OPUS_STAGING_COPY_FAILED:'Preparing a compatible Ogg copy failed. Check S3 access, cross-account and KMS permissions.',
  OPUS_STAGING_CLEANUP_FAILED:'Temporary Ogg copy was not removed. Apply S3 lifecycle expiration to staging objects.',
  S3_NO_SUPPORTED_AUDIO:'S3 scanner found objects but no supported audio files. JSON metadata is not an audio recording.',
  CONFIG_STORE_RECOVERED:'Central storage configuration connection recovered.',
  S3_STORAGE_NOT_CONFIGURED:'S3 input/output is not yet configured (optional until audio batch processing).',
  APIM_NOT_CONFIGURED:'APIM endpoint or credential is missing; AI analysis is unavailable.',
  AWS_IAM_NOT_CONFIGURED:'AWS IAM workload identity is missing or not approved.',
  NOT_CONFIGURED:'A required provider or integration is not configured for this request.',
  PROCESSING_GUARD_UNAVAILABLE:'The request-processing safeguard is unavailable.',
  TOO_MANY_REQUESTS:'Request rate limit reached.',
  PUBLISH_FAILED:'Publishing a QA package failed.',
  UNKNOWN_API_FAILURE:'An API request failed. Review platform logs using its status code.'
};
function normalizedCode(raw) {
  const value=String(raw||'UNKNOWN_API_FAILURE');
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(value)?value:'UNKNOWN_API_FAILURE';
}
function sanitizedComponent(value){
  return COMPONENTS.has(value)?value:'api';
}
export function createDiagnosticEvents({maxEvents=150,now=()=>Date.now(),write=console}={}) {
  const events=[];
  const limit=Math.max(25,Math.min(500,Number(maxEvents)||150));
  let serial=0;
  function record({level='error',component='api',code='UNKNOWN_API_FAILURE',httpStatus=null}={}) {
    const severity=LEVELS.has(level)?level:'error';
    const safeCode=normalizedCode(code);
    const event={
      id:++serial,
      at:new Date(now()).toISOString(),
      level:severity,component:sanitizedComponent(component),
      code:safeCode,
      summary:CODES[safeCode]||'A '+sanitizedComponent(component)+' operation returned '+safeCode+'.',
      httpStatus:Number.isInteger(httpStatus)&&httpStatus>=400&&httpStatus<=599?httpStatus:null
    };
    events.unshift(event);
    if(events.length>limit)events.length=limit;
    const output={event:'mafer_operational_diagnostic',...event};
    if(severity==='error')write.error?.(JSON.stringify(output));
    else if(severity==='warning')write.warn?.(JSON.stringify(output));
    else write.info?.(JSON.stringify(output));
    return event;
  }
  function snapshot({limit=20}={}){
    const visible=events.slice(0,Math.max(1,Math.min(100,Number(limit)||20)));
    const since=now()-60*60*1000;
    return {retention:'per_pod_memory',limit:events.length,shown:visible.length,
      lastHourErrors:events.filter(e=>e.level==='error'&&Date.parse(e.at)>=since).length,
      lastHourWarnings:events.filter(e=>e.level==='warning'&&Date.parse(e.at)>=since).length,
      latest:events[0]||null,events:visible};
  }
  return {record,snapshot};
}
export function operationComponent(path) {
  if(path==='/api/transcribe')return 'transcription';
  if(path==='/api/analyze'||path==='/api/identify-speakers')return 'apim';
  if(path.startsWith('/api/storage/')||path==='/api/connections/health')return 'storage';
  if(path==='/api/publish')return 's3';
  return 'api';
}
export function operationalStatus({central={},integrations={},scanner={},logs={}}={}){
  const failures=[];
  const notices=[];
  if(['unavailable','invalid'].includes(central.status))
    failures.push('Central storage configuration is unavailable.');
  else if(central.status==='not_configured')
    notices.push('Central SSM configuration is not provisioned.');
  if(scanner.enabled&&scanner.scannedObjects>0&&scanner.audioObjects===0)
    notices.push('S3 objects found, but no supported audio files in the last scan segment. JSON objects are ignored by transcription.');
  if(scanner.status==='error')
    failures.push('Automatic S3 scanner encountered an error.');
  else if(scanner.status==='not_configured'&&scanner.enabled)
    notices.push('Automatic S3 scanner needs valid S3 paths or IAM.');
  if(!integrations.intelligenceConfigured)
    notices.push('APIM is not configured for analysis.');
  if(!integrations.s3Configured)
    notices.push('S3 is optional and not configured.');
  if(integrations.s3Configured&&!integrations.awsIamConfigured)
    failures.push('S3 is configured but AWS IAM identity is unavailable.');
  const recentFailures=Number(logs.lastHourErrors)||0;
  const level=failures.length?'error':recentFailures?'warning':notices.length?'warning':'ok';
  return {level,label:level==='error'?'Failure detected':level==='warning'?'Attention / not verified':'No detected issues',
    activeFailures:failures,notices,recentFailures,
    note:'Provider configuration is not a live connectivity test. Recent events are in-memory and reset when the pod restarts.'};
}
