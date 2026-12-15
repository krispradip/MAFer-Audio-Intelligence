/**
 * Genesys Cloud native S3 layout.
 * Keys are not URLs: retain exact S3 prefix text, including spaces.
 * A conversation's source hierarchy is mirrored under the configured output
 * master folder, with a stable per-recording run ID to avoid collisions.
 */
const SUPPORTED_AUDIO=/\.(mp3|wav|m4a|aac|flac|ogg|opus|webm|mp4|amr)$/i;
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const segments=s=>String(s||'').split('/').filter(Boolean);
const trim=s=>String(s||'').replace(/^\/+|\/+$/g,'');
const join=(...items)=>items.map(trim).filter(Boolean).join('/');
export function supportedAudioKey(key){
  return typeof key==='string'&&SUPPORTED_AUDIO.test(key);
}
export function conversationIdFromS3Key(key){
  for(const section of segments(key)){
    const match=/^conversation_id=(.+)$/i.exec(section);
    if(match&&ID.test(match[1]))return match[1].toLowerCase();
  }
  return null;
}
export function genesysDateParts(key) {
  const parts=segments(key);
  const read=(name)=>parts.find(part=>part.startsWith(name+'='))?.slice(name.length+1);
  const year=read('year'),month=read('month'),day=read('day'),hour=read('hour');
  const numeric=[year,month,day,hour].map(x=>Number(x));
  if([year,month,day,hour].some(x=>!/^\d{1,4}$/.test(x||'')))return null;
  if(numeric[0]<2000||numeric[0]>2100||numeric[1]<1||numeric[1]>12||
     numeric[2]<1||numeric[2]>31||numeric[3]<0||numeric[3]>23)return null;
  return {year,month,day,hour};
}
/**
 * Input is a tenant-level prefix, not an individual call:
 * external-genesys-cloud-2/<tenant>/year=.../conversation_id=.../file.wav
 * Output keeps <tenant>/year=.../conversation_id=... inside the
 * "audiotranscription outputs/" master folder.
 */
export function mirroredS3OutputPrefix({inputKey,inputPrefix,outputPrefix,runId}){
  const key=String(inputKey||'');
  const base=String(inputPrefix||'');
  if(!base||!key.startsWith(base)||key===base)
    throw Object.assign(new Error('Audio object is outside the configured Genesys input root.'),
      {code:'S3_SOURCE_OUTSIDE_PREFIX'});
  const path=segments(key);
  const last=path.at(-1);
  if(!last||!last.includes('.'))
    throw Object.assign(new Error('S3 audio object is missing a file name.'),
      {code:'S3_SOURCE_INVALID'});
  const suffix=String(runId||'');
  if(!/^[a-zA-Z0-9_-]{8,90}$/.test(suffix))
    throw Object.assign(new Error('Invalid output run identifier.'),{code:'S3_OUTPUT_RUN_INVALID'});
  return join(outputPrefix,...path.slice(0,-1),'run-'+suffix);
}
export function s3FailureMarkerPath(args){
  return mirroredS3OutputPrefix(args)+'/failure.json';
}
