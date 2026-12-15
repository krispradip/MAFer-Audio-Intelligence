import {createHash} from 'node:crypto';
import {awsRoleOptions,awsRoleStatus} from './aws-role.js';
import {S3Client,ListObjectsV2Command,GetObjectCommand,PutObjectCommand,HeadObjectCommand} from '@aws-sdk/client-s3';
import {amazonTranscribeS3} from './aws-transcribe.js';
import {handle as intelligenceAPI} from '../worker.mjs';
import {deriveTimelineMetrics} from '../public/timeline-metrics.js';
import {metadataFromJson,conversationIdFromFilename} from '../public/metadata.js';
import {candidateGenesysMetadataKeys,matchesGenesysMetadata,
  normalizedGenesysMetadata,recordingIdFromKey} from './genesys-recording-metadata.js';
import {supportedAudioKey,conversationIdFromS3Key,genesysDateParts,
  mirroredS3OutputPrefix,s3FailureMarkerPath} from './genesys-s3-layout.js';

const noSlash=s=>String(s||'').replace(/^\/+/, '').replace(/\/+/g,'/');
const pathPart=(value,fallback='Unknown')=>String(value||'').trim().replace(/[^a-zA-Z0-9._-]/g,'_').replace(/^\.+/,'').slice(0,90)||fallback;
const join=(prefix,...parts)=>[noSlash(prefix).replace(/\/$/,''),...parts].filter(Boolean).join('/');
const fingerprint=(bucket,key,etag)=>createHash('sha256').update(bucket+'\n'+key+'\n'+String(etag||'')).digest('hex').slice(0,20);
function outputPrefix(env,sourceKey,sourceHash){
  return mirroredS3OutputPrefix({inputKey:sourceKey,
    inputPrefix:env.S3_INPUT_PREFIX||'01_Incoming/',
    outputPrefix:env.S3_OUTPUT_PREFIX||'03_Completed/',runId:sourceHash});
}
async function exists(s3,bucket,key){
  try{await s3.send(new HeadObjectCommand({Bucket:bucket,Key:key}));return true;}
  catch(e){if(e?.$metadata?.httpStatusCode===404||e.name==='NotFound'||e.name==='NoSuchKey')return false;throw e;}
}
async function readJson(s3,bucket,key){
  const r=await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}));
  const text=await r.Body.transformToString();
  if(text.length>256*1024)throw Error('Metadata sidecar too large.');
  return JSON.parse(text);
}
export async function sourceMetadata(s3,bucket,key){
  const conversationFromPath=conversationIdFromS3Key(key);
  let raw=null,metadataKey='';
  for(const candidate of candidateGenesysMetadataKeys(key)){
    let value;
    try{value=await readJson(s3,bucket,candidate);}
    catch(error){
      if(error?.$metadata?.httpStatusCode===404||error?.name==='NoSuchKey'||
        error?.name==='NotFound')continue;
      throw error; // Access denied and malformed JSON must never be treated as missing.
    }
    if(!matchesGenesysMetadata(value,key,candidate,conversationFromPath)){
      if(!candidate.endsWith('/opus_metadata.json'))
        throw Object.assign(new Error('Genesys sidecar metadata does not match the audio recording.'),
          {code:'GENESYS_METADATA_MISMATCH'});
      continue; // Generic batch sidecar is ambiguous; never copy other agent IDs.
    }
    raw=value;metadataKey=candidate;break;
  }
  const parsed=raw?metadataFromJson(raw):{};
  const enriched=raw?normalizedGenesysMetadata(raw,conversationFromPath):{};
  const parts=key.split('/');
  const knownBU=['SHARE','VOX','Retail','AMBU'];
  const tagged=parts.map(x=>x.replace(/^bu=/i,''))
    .find(x=>knownBU.some(v=>v.toLowerCase()===x.toLowerCase()));
  const bu=parsed.bu||knownBU.find(v=>v.toLowerCase()===String(tagged||'').toLowerCase())||'';
  const conversationId=conversationFromPath||parsed.conversationId||
    conversationIdFromFilename(parts.at(-1));
  return {...parsed,...enriched,conversationId,
    recordingId:enriched.recordingId||recordingIdFromKey(key),
    bu,agentName:parsed.agentName||'',brand:parsed.brand||'',market:parsed.market||'',
    s3Partition:genesysDateParts(key),
    metadataAssociation:raw?'matched':'not_found_or_unmatched',
    metadataKey:metadataKey||null,
    source:'S3 automatic ingestion'};
}
async function internalRequest(endpoint,data,env){
  const r=await intelligenceAPI(new Request('http://internal.mafer/api/'+endpoint,{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(data)
  }),env);
  const body=await r.json();
  if(!r.ok||!body.ok)throw Error(endpoint+' failed: '+String(body?.error?.message||'HTTP '+r.status).slice(0,200));
  return body;
}
async function putJson(s3,bucket,key,data,env){
  const args={Bucket:bucket,Key:key,Body:JSON.stringify(data,null,2)+'\n',ContentType:'application/json'};
  if(env.S3_KMS_KEY_ID){args.ServerSideEncryption='aws:kms';args.SSEKMSKeyId=env.S3_KMS_KEY_ID;}
  await s3.send(new PutObjectCommand(args));
}
async function putText(s3,bucket,key,text,env){
  const args={Bucket:bucket,Key:key,Body:text,ContentType:'text/plain; charset=utf-8'};
  if(env.S3_KMS_KEY_ID){args.ServerSideEncryption='aws:kms';args.SSEKMSKeyId=env.S3_KMS_KEY_ID;}
  await s3.send(new PutObjectCommand(args));
}
export function createS3Processor(env,processingEnv){
  const enabled=String(env.S3_PROCESS_ENABLED||'false').toLowerCase()==='true';
  const region=env.AWS_REGION||env.AWS_DEFAULT_REGION;
  const inputBucket=env.S3_INPUT_BUCKET,outputBucket=env.S3_OUTPUT_BUCKET;
  const intervalMs=Math.max(30000,Number(env.S3_SCAN_INTERVAL_SECONDS||90)*1000);
  const state={enabled,ready:false,status:enabled?'initializing':'disabled',
    scannedAt:null,current:null,completed:0,needsReview:0,failed:0,queued:0,
    scannedObjects:0,audioObjects:0,nonAudioObjects:0,scanHasMore:false,
    errors:[],recent:[]};
  if(!enabled)return {state,start(){},stop(){}};
  // The unattended S3 scanner is optional. Bad storage configuration must never
  // prevent the UI, manual testing and independent APIM routes from starting.
  const unavailable=reason=>{
    state.status='not_configured';
    state.errors.push(reason);
    return {state,start(){},stop(){}};
  };
  if(!region||!inputBucket||!outputBucket)
    return unavailable('S3 scanner requires AWS_REGION, S3_INPUT_BUCKET and S3_OUTPUT_BUCKET.');
  if(inputBucket===outputBucket){
    const input=noSlash(env.S3_INPUT_PREFIX||'01_Incoming/'),output=noSlash(env.S3_OUTPUT_PREFIX||'03_Completed/');
    if(input===output||output.startsWith(input)||input.startsWith(output))
      return unavailable('S3 input and output prefixes must not overlap.');
  }
  if(!awsRoleStatus(env).ready)
    return unavailable('S3 scanner requires an approved EKS IAM workload identity.');
  const s3=new S3Client(awsRoleOptions(env));
  let busy=false,stopped=false,timer,nextContinuationToken;
  async function writePackage(prefix,data){
    for(const [path,body] of Object.entries(data)){
      if(path==='manifest.json')continue;
      if(typeof body==='string')await putText(s3,outputBucket,join(prefix,path),body,env);
      else await putJson(s3,outputBucket,join(prefix,path),body,env);
    }
    // The manifest is the publication marker; write it last.
    await putJson(s3,outputBucket,join(prefix,'manifest.json'),data['manifest.json'],env);
  }
  async function processObject(obj){
    const sourceHash=fingerprint(inputBucket,obj.Key,obj.ETag);
    const meta=await sourceMetadata(s3,inputBucket,obj.Key);
    const prefix=outputPrefix(env,obj.Key,sourceHash);
    const manifestKey=join(prefix,'manifest.json');
    if(await exists(s3,outputBucket,manifestKey))return {skipped:true};
    state.current={sourceKey:obj.Key,stage:'transcription'};
    const transcript=await amazonTranscribeS3({inputBucket,inputKey:obj.Key,
      requestedLanguage:'',env,outputBucket,outputKeyPrefix:prefix});
    let mapping={},roleSource='needs_human_review',roleLabels=[],intelligence=null,analysis=null;
    const speakerResult=await internalRequest('identify-speakers',{segments:transcript.segments},processingEnv);
    mapping=speakerResult.speakerMapping;
    roleLabels=speakerResult.speakers||[];
    if(!speakerResult.requiresReview){
      roleSource='transcript_inference_unverified';
      state.current.stage='intelligence';
      analysis=await internalRequest('analyze',{segments:transcript.segments,
        speakerMapping:mapping,roleSource,metadata:meta},processingEnv);
      intelligence=analysis.intelligence;
    }
    const status=intelligence?'COMPLETE':'NEEDS_SPEAKER_REVIEW';
    const fullTranscript={...transcript,
      segments:transcript.segments.map(s=>({...s,speaker:mapping[s.speakerId]||'Unverified'}))};
    const summary=intelligence?{
      summary:intelligence.summary,reasonForContact:intelligence.reasonForContact,
      issues:intelligence.issues,actions:intelligence.actions,resolution:intelligence.resolution,
      commitments:intelligence.commitments,nextSteps:intelligence.nextSteps,
      closingSentiment:intelligence.closingSentiment
    }:{status:'NEEDS_SPEAKER_REVIEW',summary:null};
    const metrics=deriveTimelineMetrics(transcript.segments,mapping,null);
    const evidence=transcript.segments.map((s,index)=>({
      index,source:'provider_timestamped_transcript',startMs:s.startMs,
      endMs:s.endMs,speakerId:s.speakerId,role:mapping[s.speakerId]||'Unverified',text:s.text
    }));
    const lineText=fullTranscript.segments.map(s=>'['+s.startMs+'-'+s.endMs+'ms] '+s.speaker+': '+s.text).join('\n')+'\n';
    const documents={
      'Full_Transcript/transcript.json':fullTranscript,
      'Full_Transcript/transcript.txt':lineText,
      'CRM_Summary/summary.json':summary,
      'Machine_Data/interaction_metadata.json':meta,
      'Machine_Data/universal_intelligence.json':intelligence||{status:'NEEDS_SPEAKER_REVIEW'},
      'Machine_Data/timeline_metrics.json':metrics,
      'Machine_Data/acoustic_evidence.json':{status:'NOT_PROCESSED',reason:'No waveform acoustic analysis is attached. Timestamp candidates are not audio-verified.'},
      'Machine_Data/evidence_provenance.json':{sourceBucket:inputBucket,sourceKey:obj.Key,sourceEtag:obj.ETag,
        speakerMappingSource:roleSource,speakerRolesVerified:false,speakerLabels:roleLabels,segments:evidence},
      'manifest.json':{schemaVersion:'1.1',status,producer:'MAFer Audio Intelligence',
        createdAt:new Date().toISOString(),source:{bucket:inputBucket,key:obj.Key,etag:obj.ETag},
        interactionId:meta.conversationId||null,bu:meta.bu||null,agentName:meta.agentName||null,
        market:meta.market||null,brand:meta.brand||null,speakerRoleSource:roleSource,
        speechStatus:'completed',intelligenceStatus:intelligence?'completed':'NEEDS_SPEAKER_REVIEW',
        acousticStatus:'NOT_PROCESSED',qaScoringPerformed:false,
        provider:transcript.provider,model:analysis?.summaryModel||null,
        files:Object.keys(documents).filter(x=>x!=='manifest.json'),outputPrefix:prefix}
    };
    state.current.stage='saving';
    await writePackage(prefix,documents);
    return {status,prefix};
  }
  async function scan(){
    if(busy||stopped)return;
    busy=true;state.status='scanning';state.scannedAt=new Date().toISOString();
    try{
      // ListObjectsV2 already traverses all nested Genesys folders when given
      // a tenant-level prefix. Page through keys with a rotating continuation
      // token so the first 500 objects cannot permanently hide later recordings.
      const cap=Math.max(100,Math.min(10000,Number(env.S3_SCAN_MAX_KEYS||2500)));
      const all=[];let cursor=nextContinuationToken,remaining=cap;
      do{
        const page=await s3.send(new ListObjectsV2Command({
          Bucket:inputBucket,Prefix:noSlash(env.S3_INPUT_PREFIX||'01_Incoming/'),
          MaxKeys:Math.min(1000,remaining),
          ...(cursor?{ContinuationToken:cursor}:{})
        }));
        const objects=page.Contents||[];
        all.push(...objects);
        remaining-=Math.max(1,objects.length);
        cursor=page.IsTruncated&&page.NextContinuationToken?page.NextContinuationToken:undefined;
      }while(cursor&&remaining>0&&!stopped);
      nextContinuationToken=cursor;
      state.scanHasMore=Boolean(cursor);
      state.scannedObjects=all.filter(x=>x?.Key&&Number(x.Size)>0).length;
      // Manual upload uses temporary audio under _manual_staging/. Never
      // ingest temporary files again while another request is transcribing.
      const stagingPrefix=join(env.S3_INPUT_PREFIX||'01_Incoming/','_manual_staging')+'/';
      const files=all.filter(x=>x?.Key&&!x.Key.startsWith(stagingPrefix)&&
          supportedAudioKey(x.Key)&&Number(x.Size)>0)
        .sort((a,b)=>new Date(a.LastModified)-new Date(b.LastModified));
      state.audioObjects=files.length;
      state.nonAudioObjects=all.filter(x=>x?.Key&&!supportedAudioKey(x.Key)&&Number(x.Size)>0).length;
      const batchLimit=Math.max(1,Math.min(25,Number(env.S3_MAX_BATCH||3)));
      state.queued=files.length;
      let attempts=0;
      for(const item of files){
        if(attempts>=batchLimit)break;
        const hash=fingerprint(inputBucket,item.Key,item.ETag);
        const failureKey=s3FailureMarkerPath({inputKey:item.Key,
          inputPrefix:env.S3_INPUT_PREFIX||'01_Incoming/',
          outputPrefix:env.S3_OUTPUT_PREFIX||'03_Completed/',runId:hash});
        state.current={sourceKey:item.Key,stage:'starting'};
        try{
          if(await exists(s3,outputBucket,failureKey))continue;
          const value=await processObject(item);
          if(!value?.skipped)attempts++;
          if(value?.status==='COMPLETE')state.completed++;
          else if(value?.status==='NEEDS_SPEAKER_REVIEW')state.needsReview++;
          state.recent.unshift({key:item.Key,status:value?.status||'SKIPPED',at:new Date().toISOString()});
        }catch(error){
          attempts++;
          state.failed++;
          const reason=String(error.message||'Processing error').slice(0,200);
          // Persist terminal failure to avoid repeatedly billing the same recording every scan.
          try{await putJson(s3,outputBucket,failureKey,{status:'FAILED',sourceBucket:inputBucket,
            sourceKey:item.Key,sourceETag:item.ETag,reason,at:new Date().toISOString(),
            retryInstruction:'Investigate then remove this failure marker to retry.'},env);}
          catch{ /* error stays visible in current pod operations state */ }
          state.errors.unshift({key:item.Key,code:typeof error.code==='string'?error.code:'S3_SCANNER_FAILED',
            message:reason,at:new Date().toISOString()});
        }
        state.recent=state.recent.slice(0,20);
        state.errors=state.errors.slice(0,20);
      }
      state.status='idle';state.ready=true;
    }catch(error){
      state.status='error';state.errors.unshift({code:typeof error.code==='string'?error.code:'S3_SCANNER_FAILED',
        message:String(error.message||'S3 scan failed').slice(0,250),at:new Date().toISOString()});
      state.errors=state.errors.slice(0,20);
    }finally{state.current=null;busy=false;}
  }
  return {state,start(){
    void scan();
    timer=setInterval(()=>{void scan();},intervalMs);
    timer.unref?.();
  },stop(){stopped=true;if(timer)clearInterval(timer);}};
}
