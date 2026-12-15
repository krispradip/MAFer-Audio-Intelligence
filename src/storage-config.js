/**
 * Central S3 paths are persisted in SSM Parameter Store, not in the browser.
 * Input/output locations never contain credentials. EKS IAM enforces AWS permissions.
 * Optional DevOps bucket/prefix allowlists narrow what administrators can select.
 */
const BUCKET=/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export class StorageConfigurationError extends Error {
  constructor(message, code='S3_PATH_INVALID', status=422) {
    super(message);
    this.name='StorageConfigurationError';
    this.code=code;
    this.status=status;
  }
}
export function parseS3Uri(value) {
  const input=String(value||'').trim();
  if(!input||input.length>950||!input.startsWith('s3://'))
    throw new StorageConfigurationError('Use an S3 path such as s3://approved-bucket/01_Incoming/.');
  const body=input.slice(5);
  const slash=body.indexOf('/');
  const bucket=slash===-1?body:body.slice(0,slash);
  const prefix=slash===-1?'':body.slice(slash+1);
  if(!BUCKET.test(bucket)||bucket.includes('..')||/^\d+\.\d+\.\d+\.\d+$/.test(bucket))
    throw new StorageConfigurationError('Invalid S3 bucket name.');
  if(!prefix||prefix.length>820||/[\\\u0000-\u001f\u007f?#%]/.test(prefix)||prefix.startsWith('/')||
     prefix.split('/').some(part=>part==='.'||part==='..'))
    throw new StorageConfigurationError('Provide a valid S3 folder prefix; root-bucket access is not permitted.');
  return {bucket,prefix:prefix.endsWith('/')?prefix:prefix+'/'};
}
function approvedNames(env,kind) {
  const base=kind==='input'?'INPUT':'OUTPUT';
  const list=String(env['S3_ALLOWED_'+base+'_BUCKETS']||env['S3_'+base+'_BUCKET']||'');
  return list.split(',').map(s=>s.trim()).filter(Boolean);
}
function approvedPrefixes(env,kind) {
  const base=kind==='input'?'INPUT':'OUTPUT';
  const defaults=kind==='input'?'01_Incoming/':'03_Completed/';
  return String(env['S3_ALLOWED_'+base+'_PREFIXES']||env['S3_'+base+'_PREFIX']||defaults)
    .split(',').map(s=>s.trim().replace(/^\/+/, '')).filter(Boolean)
    .map(s=>s.endsWith('/')?s:s+'/');
}
export function approvedStoragePath(env,kind,uri) {
  if(!['input','output'].includes(kind))
    throw new StorageConfigurationError('Unknown storage destination.');
  const parsed=parseS3Uri(uri);
  const allowed=approvedNames(env,kind);
  if(!allowed.length)
    throw new StorageConfigurationError('S3 '+kind+' location is not yet approved in the deployment settings.',
      'S3_APPROVAL_MISSING',503);
  if(!allowed.includes(parsed.bucket)||!approvedPrefixes(env,kind).some(prefix=>parsed.prefix.startsWith(prefix)))
    throw new StorageConfigurationError('Selected S3 '+kind+' location is outside the approved bucket/prefix scope.',
      'S3_LOCATION_FORBIDDEN',403);
  return parsed;
}
export function resolveManualStorage(env,settings={}) {
  if(settings===null||typeof settings!=='object'||Array.isArray(settings))
    throw new StorageConfigurationError('Invalid S3 location settings.');
  const input=settings.inputUri?approvedStoragePath(env,'input',settings.inputUri):null;
  const output=settings.outputUri?approvedStoragePath(env,'output',settings.outputUri):null;
  return {
    ...env,
    ...(input?{S3_INPUT_BUCKET:input.bucket,S3_INPUT_PREFIX:input.prefix}:{}),
    ...(output?{S3_OUTPUT_BUCKET:output.bucket,S3_OUTPUT_PREFIX:output.prefix}:{})
  };
}
export function storagePolicySummary(env) {
  return {inputAvailable:approvedNames(env,'input').length>0,
    outputAvailable:approvedNames(env,'output').length>0,
    configurationScope:'central_ssm',
    backgroundScanner:'central_ssm'};
}

export function validateCentralStorage(env,settings) {
  const inputUri=String(settings?.inputUri||'').trim();
  const outputUri=String(settings?.outputUri||'').trim();
  if(settings?.scanEnabled===true&&(!inputUri||!outputUri))
    throw new StorageConfigurationError('Both paths are required for unattended scanning.');
  function select(kind,uri) {
    if(!uri)return null;
    const allow=approvedNames(env,kind);
    return allow.length?approvedStoragePath(env,kind,uri):parseS3Uri(uri);
  }
  const input=select('input',inputUri),output=select('output',outputUri);
  if(input&&output&&input.bucket===output.bucket &&
    (input.prefix.startsWith(output.prefix)||output.prefix.startsWith(input.prefix)))
    throw new StorageConfigurationError('S3 input and output prefixes must not overlap.');
  return {inputUri:input?'s3://'+input.bucket+'/'+input.prefix:'',
    outputUri:output?'s3://'+output.bucket+'/'+output.prefix:'',
    scanEnabled:settings?.scanEnabled===true};
}
export function applyCentralStorage(env,config) {
  // SSM config is authoritative once activated; a missing SSM parameter can
  // safely initialize with empty paths and keep the application available.
  const configStatus=config?.status||'not_configured';
  // A Helm-supplied path can support manual recording transcription before
  // the first SSM save. Never activate the unattended scanner just because
  // a path exists: automatic processing is an explicit administrator opt-in.
  if(configStatus==='not_configured'||configStatus==='empty')
    return {...env,S3_PROCESS_ENABLED:'false'};
  const normalized=validateCentralStorage(env,config?.settings||{});
  const input=normalized.inputUri?parseS3Uri(normalized.inputUri):null;
  const output=normalized.outputUri?parseS3Uri(normalized.outputUri):null;
  return {...env,
    S3_INPUT_BUCKET:input?.bucket||'',
    S3_INPUT_PREFIX:input?.prefix||env.S3_INPUT_PREFIX||'01_Incoming/',
    S3_OUTPUT_BUCKET:output?.bucket||'',
    S3_OUTPUT_PREFIX:output?.prefix||env.S3_OUTPUT_PREFIX||'03_Completed/',
    S3_PROCESS_ENABLED:String(normalized.scanEnabled)};
}
