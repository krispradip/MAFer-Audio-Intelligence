/**
 * Resolve Genesys S3 recording companion metadata without attaching a
 * different recording's metadata to an audio file.
 * Standard Genesys export: <recordingId>.opus + <recordingId>.opus_metadata.json.
 * Also accepts the user-reported opus_metadata.json batch filename, but only
 * when recordingId or filePath proves that it belongs to the selected audio.
 */
const NAME=/^[a-zA-Z0-9_-]{6,140}$/;
export function recordingIdFromKey(audioKey){
  const filename=String(audioKey||'').split('/').at(-1)||'';
  return filename.replace(/\.[^.]+$/,'');
}
export function candidateGenesysMetadataKeys(audioKey){
  const key=String(audioKey||'');
  const dot=key.lastIndexOf('.');
  const stem=dot>=0?key.slice(0,dot):key;
  const directory=key.slice(0,key.lastIndexOf('/')+1);
  const all=[key+'_metadata.json',stem+'_metadata.json',stem+'.metadata.json',
    stem+'.json',key+'.json',directory+'opus_metadata.json'];
  return [...new Set(all)];
}
function validObject(value){
  return value&&typeof value==='object'&&!Array.isArray(value);
}
function sameId(a,b){
  return String(a||'').toLowerCase()===String(b||'').toLowerCase();
}
export function matchesGenesysMetadata(meta,audioKey,metadataKey,conversationId){
  if(!validObject(meta))return false;
  if(meta.conversationId&&conversationId&&!sameId(meta.conversationId,conversationId))
    return false;
  const generic=metadataKey.endsWith('/opus_metadata.json');
  const recordingId=recordingIdFromKey(audioKey);
  if(meta.recordingId&&!sameId(meta.recordingId,recordingId))return false;
  if(!generic)return true; // filename-matched metadata accepted
  // Generic per-batch metadata can be used only when explicitly matched to
  // this recording; do not infer the right agent from another .opus file.
  const filename=audioKey.split('/').at(-1);
  const metaFilename=String(meta.filePath||'').split('/').at(-1);
  return Boolean((meta.recordingId&&sameId(meta.recordingId,recordingId))||
    (metaFilename&&metaFilename===filename));
}
export function normalizedGenesysMetadata(raw,conversationId){
  if(!validObject(raw))return {};
  const str=(v,max=160)=>typeof v==='string'?v.slice(0,max):'';
  const arr=(v)=>Array.isArray(v)?v.filter(x=>typeof x==='string').slice(0,25).map(x=>x.slice(0,128)):[];
  // Do not invent agent names from userIds; they are opaque Genesys IDs.
  return {
    conversationId:str(raw.conversationId||conversationId),
    recordingId:str(raw.recordingId),
    organizationId:str(raw.organizationId),
    conversationStartTime:str(raw.conversationStartTime),
    conversationEndTime:str(raw.conversationEndTime),
    recordingStartTime:str(raw.startTime),
    recordingEndTime:str(raw.endTime),
    recordingDurationMs:Number.isInteger(raw.durationMs)&&raw.durationMs>=0?raw.durationMs:null,
    direction:['inbound','outbound'].includes(String(raw.initialDirection||'').toLowerCase())
      ?String(raw.initialDirection).toLowerCase():'',
    mediaType:str(raw.mediaType),
    mediaSubtype:str(raw.mediaSubtype),
    provider:str(raw.provider),
    queueIds:arr(raw.queueIds),
    userIds:arr(raw.userIds),
    wrapupCodes:arr(raw.wrapupCodes),
    languageIds:arr(raw.languageIds),
    metadataSource:'genesys-recording-export'
  };
}
