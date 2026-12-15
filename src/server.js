import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname,extname,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {S3Client,ListObjectsV2Command} from '@aws-sdk/client-s3';
import {awsRoleOptions,awsRoleStatus} from './aws-role.js';
import {handle} from '../worker.mjs';
import {createProcessingGuard} from './processing-guard.js';
import {createS3Processor} from './s3-processor.js';
import {publishManualPackage} from './publish.js';
import {parseS3Uri,validateCentralStorage,applyCentralStorage,storagePolicySummary} from './storage-config.js';
import {createCentralStorageStore} from './central-storage-store.js';
import {createDiagnosticEvents,operationComponent,operationalStatus} from './diagnostic-events.js';

// Same Node.js 24 EKS pattern as corporate MAFerLens: serve public/ and APIs on 8080.
const PUBLIC_DIR=resolve(dirname(fileURLToPath(import.meta.url)),'../public');
const TYPES={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8',
  '.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8',
  '.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
function responseJson(obj,status=200){
  return new Response(JSON.stringify(obj),{status,headers:{
    'content-type':'application/json; charset=utf-8','cache-control':'no-store',
    'x-content-type-options':'nosniff'}});
}
async function serveAsset(request){
  if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405,headers:{allow:'GET, HEAD'}});
  let path;
  try{path=decodeURIComponent(new URL(request.url).pathname);}
  catch{return new Response('Bad path',{status:400});}
  const filename=resolve(PUBLIC_DIR,'.'+(path==='/'?'/index.html':path));
  if(!filename.startsWith(PUBLIC_DIR+sep))return new Response('Not found',{status:404});
  try{
    const body=await readFile(filename);
    return new Response(request.method==='HEAD'?null:body,{
      headers:{'content-type':TYPES[extname(filename)]||'application/octet-stream',
        'x-content-type-options':'nosniff','cache-control':'no-cache'}});
  }catch(e){
    if(['ENOENT','EISDIR','ENOTDIR','EINVAL'].includes(e.code))return new Response('Not found',{status:404});
    throw e;
  }
}
// Kubernetes readiness checks application availability, not optional external providers.
// Keep detailed provider configuration independent so disabled integrations are visible.
function requiredReady(env){
  const audio=env.TRANSCRIPTION_PROVIDER||'amazon';
  const analysis=env.ANALYSIS_PROVIDER||'enterprise';
  const region=env.AWS_REGION||env.AWS_DEFAULT_REGION;
  const s3Configured=Boolean(env.S3_INPUT_BUCKET&&env.S3_OUTPUT_BUCKET);
  const awsRole=awsRoleStatus(env);
  const transcriptionConfigured=audio==='amazon'&&Boolean(region)&&s3Configured&&awsRole.ready;
  const intelligenceConfigured=analysis==='enterprise'&&Boolean(env.ENTERPRISE_AI_ENDPOINT&&env.ENTERPRISE_AI_API_KEY&&
    !String(env.ENTERPRISE_AI_API_KEY).startsWith('vault:'));
  const s3ScanEnabled=String(env.S3_PROCESS_ENABLED||'false').toLowerCase()==='true';
  return {ready:true,applicationReady:true,transcriptionConfigured,intelligenceConfigured,
    s3Configured,awsRegionConfigured:Boolean(region),awsIamConfigured:awsRole.ready,awsAuthMode:awsRole.mode,
    s3ScanEnabled,transcriptionProvider:audio,intelligenceProvider:analysis,
    note:'Readiness confirms the running API, not cloud provider connectivity.'};
}
const publicConfig=(env,central)=>({
  storage:{
    inputUri:central.settings?.inputUri||'',
    outputUri:central.settings?.outputUri||'',
    scanEnabled:central.settings?.scanEnabled===true,
    state:central.status,
    persistence:'AWS SSM Parameter Store',
    globallyShared:central.status==='configured'||central.status==='empty',
    canSave:central.status!=='not_configured'&&central.status!=='unavailable'&&
      Boolean(env.CONFIG_ADMIN_TOKEN&&!String(env.CONFIG_ADMIN_TOKEN).startsWith('vault:')),
    adminAccessConfigured:Boolean(env.CONFIG_ADMIN_TOKEN&&!String(env.CONFIG_ADMIN_TOKEN).startsWith('vault:'))
  },
  transcriptionProvider:env.TRANSCRIPTION_PROVIDER||'amazon',
  analysisProvider:env.ANALYSIS_PROVIDER||'enterprise',
  analysisModel:env.ANALYSIS_MODEL||'gpt-4o',
  awsRegion:env.AWS_REGION||env.AWS_DEFAULT_REGION||null,
  input:{type:'s3',bucket:env.S3_INPUT_BUCKET||null,prefix:env.S3_INPUT_PREFIX||'01_Incoming/'},
  output:{type:'s3',bucket:env.S3_OUTPUT_BUCKET||null,prefix:env.S3_OUTPUT_PREFIX||'03_Completed/'},
  scanEnabled:String(env.S3_PROCESS_ENABLED||'false')==='true',
  configurationSource:'EKS runtime environment and secret bindings',
  runtimeSettingsEditable:true,
  awsAuthMode:awsRoleStatus(env).mode,
  storagePolicy:storagePolicySummary(env),
  credentialsSource:'EKS IAM role for AWS; Vault for enterprise APIM only'
});
function authorizeConfigEdit(request,env){
  const expected=String(env.CONFIG_ADMIN_TOKEN||'');
  if(!expected||expected.startsWith('vault:'))
    return {ok:false,status:503,code:'ADMIN_AUTH_NOT_CONFIGURED',
      message:'Configuration write access is not yet configured by DevOps.'};
  const authorization=request.headers.get('authorization')||'';
  if(!authorization.startsWith('Bearer '))
    return {ok:false,status:403,code:'ADMIN_AUTH_REQUIRED',message:'Administrator authorization required.'};
  const supplied=authorization.slice(7);
  const a=Buffer.from(expected),b=Buffer.from(supplied);
  if(a.length!==b.length||!timingSafeEqual(a,b))
    return {ok:false,status:403,code:'ADMIN_AUTH_INVALID',message:'Invalid administrator authorization.'};
  return {ok:true};
}
export function createAppServer(rawEnv=process.env,dependencies={}){
  const env={
    ...rawEnv,
    TRANSCRIPTION_PROVIDER:rawEnv.TRANSCRIPTION_PROVIDER||'amazon',
    ANALYSIS_PROVIDER:rawEnv.ANALYSIS_PROVIDER||'enterprise'
  };
  const applicationEnv={...env,AUDIO_RATE_LIMITER:createProcessingGuard({
    limit:Math.max(5,Number(env.APP_REQUEST_LIMIT_PER_MINUTE||40))})};
  const store=dependencies.store||createCentralStorageStore(env);
  const diagnostics=dependencies.diagnostics||createDiagnosticEvents({maxEvents:env.DIAGNOSTIC_LOG_MAX_EVENTS||150});
  let previousCentralStatus=null;
  let previousScannerFailureKey='';
  let noAudioWarned=false;
  let processor=createS3Processor({...env,S3_PROCESS_ENABLED:'false'},applicationEnv);
  let scanSignature='';
  async function runtime(){
    let central;
    try{central=await store.get();}
    catch(error){
      central={settings:{inputUri:'',outputUri:'',scanEnabled:false},
        status:'unavailable',source:'ssm',errorCode:error.code||'STORAGE_SETTINGS_UNAVAILABLE'};
    }
    if(central.status!==previousCentralStatus){
      if(central.status==='unavailable'||central.status==='invalid')
        diagnostics.record({component:'configuration',code:central.errorCode||'STORAGE_SETTINGS_UNAVAILABLE',level:'error'});
      else if(previousCentralStatus==='unavailable'||previousCentralStatus==='invalid')
        diagnostics.record({component:'configuration',code:'CONFIG_STORE_RECOVERED',level:'info'});
      previousCentralStatus=central.status;
    }
    let effective;
    try{effective=central.status==='unavailable'
      ?{...env,S3_PROCESS_ENABLED:'false'}
      :applyCentralStorage(env,central);}
    catch(error){
      central={...central,status:'invalid',errorCode:error.code||'STORAGE_SETTINGS_INVALID'};
      effective={...env,S3_INPUT_BUCKET:'',S3_OUTPUT_BUCKET:'',S3_PROCESS_ENABLED:'false'};
    }
    const sig=[effective.S3_INPUT_BUCKET,effective.S3_INPUT_PREFIX,
      effective.S3_OUTPUT_BUCKET,effective.S3_OUTPUT_PREFIX,effective.S3_PROCESS_ENABLED].join('|');
    if(sig!==scanSignature){
      // Do not run two scanners against the same recordings while switching
      // bucket/prefix settings; apply the change once the active scan is idle.
      if(processor.state?.status!=='scanning'&&!processor.state?.current){
        processor.stop();
        processor=createS3Processor(effective,{...applicationEnv,...effective});
        scanSignature=sig;
        if(server.listening)processor.start();
      }
    }
    const scannerError=processor.state.errors?.[0];
    const failureKey=processor.state.status==='error'||(processor.state.failed||0)>0
      ? [processor.state.status,processor.state.failed||0,
          typeof scannerError==='object'?scannerError.at||'':''].join('|')
      : '';
    if(failureKey&&failureKey!==previousScannerFailureKey){
      diagnostics.record({component:'scanner',code:scannerError?.code||'S3_SCANNER_FAILED',level:'error'});
      previousScannerFailureKey=failureKey;
    }
    if(!failureKey)previousScannerFailureKey='';
    const hasOnlyNonAudio=processor.state.enabled&&
      processor.state.scannedObjects>0&&processor.state.audioObjects===0;
    if(hasOnlyNonAudio&&!noAudioWarned)
      diagnostics.record({component:'scanner',code:'S3_NO_SUPPORTED_AUDIO',level:'warning'});
    noAudioWarned=hasOnlyNonAudio;
    return {effective,central};
  }
  const origin=new URL(env.PUBLIC_ORIGIN||'http://localhost:8080').origin;
  const server=createServer({requestTimeout:720000,headersTimeout:20000},async(incoming,outgoing)=>{
    try{
      const chunks=[];let size=0;
      for await(const chunk of incoming){
        size+=chunk.length;
        if(size>27*1024*1024){
          outgoing.writeHead(413,{'content-type':'application/json',connection:'close'});
          outgoing.end(JSON.stringify({ok:false,error:{code:'TOO_LARGE',message:'Maximum request size exceeded.'}}));
          return;
        }
        chunks.push(chunk);
      }
      const request=new Request(origin+(incoming.url||'/'),{
        method:incoming.method,headers:incoming.headers,
        ...(!['GET','HEAD'].includes(incoming.method)?{body:Buffer.concat(chunks)}:{})
      });
      const path=new URL(request.url).pathname;
      let reply;
      // Liveness/readiness never rely on optional external configuration services.
      if(path==='/readyz'&&request.method==='GET'){
        const ready=requiredReady(env);reply=responseJson(ready,ready.ready?200:503);
      }
      else if(path==='/api/livez'&&request.method==='GET')reply=responseJson({ok:true,service:'mafer-audio-intelligence'});
      else if(path==='/api/config'&&request.method==='GET'){
        const {effective,central}=await runtime();
        reply=responseJson({ok:true,config:publicConfig(effective,central)});
      }
      else if(path==='/api/operations'&&request.method==='GET'){
        const {effective,central}=await runtime();
        const integration=requiredReady(effective);
        const logSummary=diagnostics.snapshot({limit:20});
        reply=responseJson({ok:true,operations:processor.state,storage:{...central.settings,state:central.status},
          integration,health:operationalStatus({central,integrations:integration,scanner:processor.state,logs:logSummary}),
          logs:logSummary});
      }
      else if(path==='/api/diagnostics'&&request.method==='GET'){
        const {effective,central}=await runtime();
        const integration=requiredReady(effective);
        const logs=diagnostics.snapshot({limit:30});
        reply=responseJson({ok:true,app:{ready:true},
          integrations:integration,
          storage:{...central.settings,state:central.status,errorCode:central.errorCode||null},
          operations:processor.state,model:effective.ANALYSIS_MODEL||'gpt-4o',
          health:operationalStatus({central,integrations:integration,scanner:processor.state,logs}),
          logs,checkedAt:new Date().toISOString(),
          note:'Configuration is not live provider connectivity verification. Logs are per-pod; use Kubernetes log collection for long-term history.'});
      }
      else if(path==='/api/storage/settings'&&request.method==='GET'){
        const {central}=await runtime();
        reply=responseJson({ok:true,storage:{...central.settings,state:central.status,
          persistence:'AWS SSM Parameter Store',globallyShared:central.status==='configured'||central.status==='empty'}});
      }
      else if(path==='/api/storage/settings'&&request.method==='POST'){
        const user=authorizeConfigEdit(request,env);
        if(!user.ok)reply=responseJson({ok:false,error:{code:user.code,message:user.message}},user.status);
        else if(request.headers.get('origin')&&request.headers.get('origin')!==origin)
          reply=responseJson({ok:false,error:{code:'ORIGIN_REJECTED',message:'Cross-origin changes blocked.'}},403);
        else {
          try{
            const raw=Buffer.concat(chunks).toString('utf8');
            if(raw.length>2400)throw Object.assign(new Error('Storage settings request too long.'),{status:413,code:'INVALID_STORAGE_SETTINGS'});
            const selected=JSON.parse(raw);
            const validated=validateCentralStorage(env,selected);
            const saved=await store.save(validated);
            const {effective}=await runtime();
            reply=responseJson({ok:true,storage:{...saved.settings,state:saved.status},integrations:requiredReady(effective)});
          }catch(error){
            reply=responseJson({ok:false,error:{code:error.code||'STORAGE_SETTINGS_SAVE_FAILED',
              message:String(error.message||'Unable to save configuration').slice(0,220)}},error.status||503);
          }
        }
      }
      else if(path==='/api/connections/health'&&request.method==='GET'){
        const {effective,central}=await runtime();
        const region=effective.AWS_REGION||effective.AWS_DEFAULT_REGION;
        const iam=awsRoleStatus(effective);
        if(!region||!effective.S3_INPUT_BUCKET||!effective.S3_OUTPUT_BUCKET||!iam.ready)
          reply=responseJson({ok:false,s3:'not_configured',configStore:central.status,
            awsAuthMode:iam.mode,reason:'S3 optional integration not configured'},503);
        else {
          const s3=new S3Client(awsRoleOptions(effective));
          try{
            await Promise.all([
              {Bucket:effective.S3_INPUT_BUCKET,Prefix:effective.S3_INPUT_PREFIX||'01_Incoming/'},
              {Bucket:effective.S3_OUTPUT_BUCKET,Prefix:effective.S3_OUTPUT_PREFIX||'03_Completed/'}
            ].map(args=>s3.send(new ListObjectsV2Command({...args,MaxKeys:1}))));
            reply=responseJson({ok:true,s3:'list_access_verified',awsAuthMode:iam.mode,region,
              configStore:central.status,transcribe:'configured_not_tested',enterpriseAI:'configured_not_tested'});
          }catch(error){reply=responseJson({ok:false,s3:'connection_failed',code:error.name||'UNKNOWN'},503);}
          finally{s3.destroy();}
        }
      }else if(path==='/api/storage/test'&&request.method==='POST'){
        const user=authorizeConfigEdit(request,env);
        if(!user.ok)reply=responseJson({ok:false,error:{code:user.code,message:user.message}},user.status);
        else {
        const submittedOrigin=request.headers.get('origin');
        if(submittedOrigin&&submittedOrigin!==origin)
          reply=responseJson({ok:false,error:{code:'ORIGIN_REJECTED',message:'Cross-origin processing blocked.'}},403);
        else {
          try{
            const raw=Buffer.concat(chunks).toString('utf8');
            if(raw.length>2500)throw Object.assign(new Error('S3 path request too long.'),{status:413,code:'S3_PATH_INVALID'});
            const requested=JSON.parse(raw);
            const current=await runtime();
            const requestedStorage=validateCentralStorage(env,{inputUri:requested.inputUri||'',
              outputUri:requested.outputUri||'',scanEnabled:false});
            const selected=applyCentralStorage(env,{status:'configured',settings:requestedStorage});
            const targets=[];
            if(requestedStorage.inputUri)targets.push({type:'input',bucket:selected.S3_INPUT_BUCKET,prefix:selected.S3_INPUT_PREFIX});
            if(requestedStorage.outputUri)targets.push({type:'output',bucket:selected.S3_OUTPUT_BUCKET,prefix:selected.S3_OUTPUT_PREFIX});
            if(!targets.length)throw Object.assign(new Error('Enter at least one S3 path to test.'),{status:422,code:'S3_PATH_INVALID'});
            const s3=new S3Client(awsRoleOptions(selected));
            try{
              for(const item of targets)
                await s3.send(new ListObjectsV2Command({Bucket:item.bucket,Prefix:item.prefix,MaxKeys:1}));
            }finally{s3.destroy();}
            reply=responseJson({ok:true,s3:'list_access_verified',paths:targets.map(x=>({type:x.type,path:'s3://'+x.bucket+'/'+x.prefix})),
              note:'S3 list access verified. Upload/write and Transcribe job permissions are not tested.'});
          }catch(error){
            reply=responseJson({ok:false,error:{code:error.code||error.name||'S3_CONNECTION_FAILED',
              message:error.status?error.message:'S3 IAM/List permission or network check failed.'}},
              Number.isInteger(error.status)?error.status:503);
          }
        }
      }}else if(path==='/api/publish'&&request.method==='POST'){
        const submittedOrigin=request.headers.get('origin');
        if(submittedOrigin&&submittedOrigin!==origin)reply=responseJson({ok:false,error:{code:'ORIGIN_REJECTED',message:'Cross-origin processing blocked.'}},403);
        else {
          try{
            const raw=Buffer.concat(chunks).toString('utf8');
            if(raw.length>300000)throw Error('Output JSON exceeds the allowed size.');
            const requestData=JSON.parse(raw);
            const {effective}=await runtime();
            const value=await publishManualPackage(requestData?.package||requestData,effective);
            reply=responseJson({ok:true,...value});
          }catch(error){reply=responseJson({ok:false,error:{code:error.code||'PUBLISH_FAILED',message:String(error.message||'Unable to save output').slice(0,230)}},Number.isInteger(error.status)?error.status:422);}
        }
      }else if(path.startsWith('/api/')&&request.method==='POST'){
        const submittedOrigin=request.headers.get('origin');
        if(submittedOrigin&&submittedOrigin!==origin)reply=responseJson({ok:false,error:{code:'ORIGIN_REJECTED',message:'Cross-origin processing blocked.'}},403);
        else {
          const {effective}=await runtime();
          reply=await handle(request,{...applicationEnv,...effective});
        }
      }else {
        const {effective}=path==='/api/health'?await runtime():{effective:env};
        reply=await handle(request,{...applicationEnv,...effective,ASSETS:{fetch:serveAsset}});
      }
      // Record only a sanitized operation category/status/code; never log customer payloads,
      // S3 object keys, prompts, token values or upstream messages.
      if(path.startsWith('/api/')&&reply.status>=400){
        let code='UNKNOWN_API_FAILURE';
        try{
          const failure=await reply.clone().json();
          code=failure?.error?.code||failure?.code||code;
        }catch{}
        diagnostics.record({level:reply.status>=500?'error':'warning',
          component:operationComponent(path),code,httpStatus:reply.status});
      }
      outgoing.writeHead(reply.status,Object.fromEntries(reply.headers));
      if(incoming.method==='HEAD')outgoing.end();
      else outgoing.end(Buffer.from(await reply.arrayBuffer()));
    }catch(error){
      if(!outgoing.headersSent)outgoing.writeHead(500,{'content-type':'application/json','cache-control':'no-store'});
      outgoing.end(JSON.stringify({ok:false,error:{code:'SERVER_ERROR',message:'Internal server error'}}));
      // Avoid logging request bodies or customer audio.
      diagnostics.record({level:'error',component:'application',code:'UNKNOWN_API_FAILURE',httpStatus:500});
    }
  });
  let poller=null;
  function start(){
    void runtime().catch(()=>{});
    if(!poller){
      poller=setInterval(()=>{void runtime().catch(()=>{});},15000);
      poller.unref?.();
    }
  }
  function stop(){
    if(poller)clearInterval(poller);
    poller=null;processor.stop();store.close?.();
  }
  return {server,get processor(){return processor;},diagnostics,ready:()=>requiredReady(env),start,stop};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const {server,start,stop}=createAppServer();
  server.listen(Number(process.env.PORT||8080),'0.0.0.0',()=>{
    console.log('MAFer Audio Intelligence EKS runtime listening on',server.address().port);
    start();
  });
  const shutdown=()=>{
    stop();
    server.close();
    setTimeout(()=>server.closeAllConnections(),25000).unref();
  };
  process.once('SIGTERM',shutdown);
  process.once('SIGINT',shutdown);
}
