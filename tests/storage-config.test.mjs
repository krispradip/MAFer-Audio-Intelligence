import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parseS3Uri,approvedStoragePath,validateCentralStorage,applyCentralStorage,storagePolicySummary}
  from '../src/storage-config.js';
import {createCentralStorageStore} from '../src/central-storage-store.js';
import {createAppServer} from '../src/server.js';

const approved={AWS_REGION:'eu-west-1',S3_ALLOWED_INPUT_BUCKETS:'approved-audio-in',
  S3_ALLOWED_OUTPUT_BUCKETS:'approved-audio-out',
  S3_ALLOWED_INPUT_PREFIXES:'01_Incoming/',
  S3_ALLOWED_OUTPUT_PREFIXES:'03_Completed/'};
const good={inputUri:'s3://approved-audio-in/01_Incoming/',
  outputUri:'s3://approved-audio-out/03_Completed/',scanEnabled:false};

test('S3 paths require explicit folder prefixes and cannot escape approved scopes',()=>{
  assert.deepEqual(parseS3Uri('s3://approved-audio-in/01_Incoming/VOX'),
    {bucket:'approved-audio-in',prefix:'01_Incoming/VOX/'});
  for(const invalid of ['https://example.com/','s3://bucket','s3://bucket/',
    's3://bucket/../private','s3://bucket/01_Incoming/../../escape',
    's3://bucket/01_Incoming/?auth=secret','s3://bucket/01_Incoming/%2e%2e',
    's3://UPPER/01_Incoming/','s3://bucket/\u0000']){
    assert.throws(()=>parseS3Uri(invalid));
  }
  assert.deepEqual(approvedStoragePath(approved,'input',good.inputUri),
    {bucket:'approved-audio-in',prefix:'01_Incoming/'});
  assert.throws(()=>approvedStoragePath(approved,'output','s3://random-bucket/03_Completed/'),
    {code:'S3_LOCATION_FORBIDDEN',status:403});
  assert.throws(()=>validateCentralStorage(approved,{...good,
    inputUri:'s3://approved-audio-in/03_Completed/'}),{code:'S3_LOCATION_FORBIDDEN'});
});
test('centrally selected paths are used by all requests, never localStorage',()=>{
  const selected=validateCentralStorage(approved,good);
  const effective=applyCentralStorage(approved,{status:'configured',settings:selected});
  assert.equal(effective.S3_INPUT_BUCKET,'approved-audio-in');
  assert.equal(effective.S3_INPUT_PREFIX,'01_Incoming/');
  assert.equal(effective.S3_OUTPUT_BUCKET,'approved-audio-out');
  assert.equal(effective.S3_OUTPUT_PREFIX,'03_Completed/');
  assert.equal(effective.S3_PROCESS_ENABLED,'false');
  assert.equal(approved.S3_INPUT_BUCKET,undefined);
  assert.deepEqual(storagePolicySummary({}),{inputAvailable:false,outputAvailable:false,
    configurationScope:'central_ssm',backgroundScanner:'central_ssm'});
  assert.throws(()=>validateCentralStorage(approved,{...good,scanEnabled:true,inputUri:''}),
    {code:'S3_PATH_INVALID'});
});
test('SSM-backed settings persist across independent service instances',async()=>{
  let backing=null;
  const client={async send(command){
    if(command.constructor.name==='GetParameterCommand'){
      if(backing===null)throw Object.assign(new Error('Not found'),{name:'ParameterNotFound'});
      return {Parameter:{Value:backing}};
    }
    if(command.constructor.name==='PutParameterCommand'){
      assert.equal(command.input.Name,'/maf/grid2-dev/genesys-transcription-service/storage');
      assert.equal(command.input.Overwrite,true);
      backing=command.input.Value;
      return {Version:1};
    }
    throw Error('Unexpected command');
  }};
  const env={STORAGE_SSM_PARAMETER_NAME:'/maf/grid2-dev/genesys-transcription-service/storage'};
  const first=createCentralStorageStore(env,{client});
  assert.equal((await first.get()).status,'empty');
  await first.save(good);
  assert.equal((await first.get()).settings.outputUri,good.outputUri);
  const second=createCentralStorageStore(env,{client});
  assert.equal((await second.get()).settings.inputUri,good.inputUri);
  assert.equal((await second.get()).status,'configured');
});
test('Configuration and Operations screens use the same centrally managed settings',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const js=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(html,/id="saveS3Paths"/);
  assert.match(html,/id="s3AdminToken"/);
  assert.match(html,/id="opsStoreStatus"/);
  assert.match(html,/id="opsTranscriptionStatus"/);
  assert.match(html,/id="runtimeInputLocation"(?![^>]*readonly)/);
  assert.match(js,/api\('storage\/settings'/);
  assert.match(js,/api\('storage\/test'/);
  assert.match(js,/fetch\('\/api\/diagnostics'/);
  assert.doesNotMatch(js,/storedS3Locations/);
  assert.match(html,/Save Shared Settings/);
});
test('backend works with empty S3 and protects shared saves with administrator authorization',async()=>{
  let persisted={...good,inputUri:'',outputUri:''};
  const store={
    async get(){return {settings:{...persisted},status:'configured',source:'ssm'};},
    async save(value){persisted={...value};return {settings:{...persisted},status:'configured'};},
    close(){}
  };
  const app=createAppServer({...approved,CONFIG_ADMIN_TOKEN:'synthetic-admin-secret',
    PUBLIC_ORIGIN:'http://localhost:8080',S3_PROCESS_ENABLED:'false'},{store});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  try{
    const ready=await fetch(origin+'/readyz');
    assert.equal(ready.status,200);
    const original=(await (await fetch(origin+'/api/config')).json()).config;
    assert.equal(original.storage.inputUri,'');
    assert.equal(original.storage.globallyShared,true);
    const denied=await fetch(origin+'/api/storage/settings',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(good)});
    assert.equal(denied.status,403);
    assert.equal((await denied.json()).error.code,'ADMIN_AUTH_REQUIRED');
    const saved=await fetch(origin+'/api/storage/settings',{method:'POST',
      headers:{'content-type':'application/json','authorization':'Bearer synthetic-admin-secret'},
      body:JSON.stringify(good)});
    assert.equal(saved.status,200);
    assert.equal((await saved.json()).storage.inputUri,good.inputUri);
    const current=(await (await fetch(origin+'/api/config')).json()).config;
    assert.equal(current.storage.inputUri,good.inputUri);
    assert.equal(current.input.bucket,'approved-audio-in');
    const diagnostics=await fetch(origin+'/api/diagnostics');
    assert.equal(diagnostics.status,200);
    const health=await diagnostics.json();
    assert.equal(health.storage.inputUri,good.inputUri);
    assert.equal(health.integrations.s3Configured,true);
    assert.equal(health.integrations.transcriptionConfigured,false); // IAM not injected in test
    assert.equal(health.app.ready,true);
    const scanner=(await (await fetch(origin+'/api/operations')).json()).operations;
    assert.equal(scanner.status,'disabled');

    const bad=await fetch(origin+'/api/storage/settings',{method:'POST',
      headers:{'content-type':'application/json','authorization':'Bearer synthetic-admin-secret'},
      body:JSON.stringify({...good,outputUri:'s3://unauthorized/03_Completed/'})});
    assert.equal(bad.status,403);
    assert.equal((await bad.json()).error.code,'S3_LOCATION_FORBIDDEN');
  }finally{
    app.stop();await new Promise(resolve=>app.server.close(resolve));
  }
});
