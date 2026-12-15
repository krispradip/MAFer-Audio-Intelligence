import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parseS3Uri,approvedStoragePath,resolveManualStorage,storagePolicySummary}
  from '../src/storage-config.js';
import {createAppServer} from '../src/server.js';

const approved={AWS_REGION:'eu-west-1',S3_ALLOWED_INPUT_BUCKETS:'approved-audio-in',
  S3_ALLOWED_OUTPUT_BUCKETS:'approved-audio-out',
  S3_ALLOWED_INPUT_PREFIXES:'01_Incoming/',
  S3_ALLOWED_OUTPUT_PREFIXES:'03_Completed/'};

test('S3 path parser requires a folder prefix and preserves case-sensitive keys',()=>{
  assert.deepEqual(parseS3Uri('s3://approved-audio-in/01_Incoming/Calls'),
    {bucket:'approved-audio-in',prefix:'01_Incoming/Calls/'});
  for(const invalid of ['https://example.com/','s3://bucket','s3://bucket/',
    's3://bucket/../private','s3://bucket/01_Incoming/../../escape',
    's3://bucket/01_Incoming/?auth=secret','s3://bucket/01_Incoming/%2e%2e',
    's3://UPPER/01_Incoming/','s3://bucket/\u0000']) {
    assert.throws(()=>parseS3Uri(invalid));
  }
});

test('UI-selected S3 locations require both approved bucket and prefix',()=>{
  assert.deepEqual(approvedStoragePath(approved,'input','s3://approved-audio-in/01_Incoming/BU1/'),
    {bucket:'approved-audio-in',prefix:'01_Incoming/BU1/'});
  assert.throws(()=>approvedStoragePath(approved,'output','s3://random-bucket/03_Completed/'),
    {code:'S3_LOCATION_FORBIDDEN',status:403});
  assert.throws(()=>approvedStoragePath(approved,'input','s3://approved-audio-in/03_Completed/'),
    {code:'S3_LOCATION_FORBIDDEN',status:403});
  assert.throws(()=>approvedStoragePath({AWS_REGION:'eu-west-1'},'input','s3://approved-audio-in/01_Incoming/'),
    {code:'S3_APPROVAL_MISSING',status:503});
});
test('manual request path choice does not mutate shared EKS configuration or add credentials',()=>{
  const selected=resolveManualStorage(approved,{
    inputUri:'s3://approved-audio-in/01_Incoming/VOX/',
    outputUri:'s3://approved-audio-out/03_Completed/VOX/'
  });
  assert.equal(selected.S3_INPUT_BUCKET,'approved-audio-in');
  assert.equal(selected.S3_INPUT_PREFIX,'01_Incoming/VOX/');
  assert.equal(selected.S3_OUTPUT_BUCKET,'approved-audio-out');
  assert.equal(selected.S3_OUTPUT_PREFIX,'03_Completed/VOX/');
  assert.equal(approved.S3_INPUT_BUCKET,undefined);
  assert.equal(selected.AWS_ACCESS_KEY_ID,undefined);
  assert.deepEqual(storagePolicySummary({}),{inputAvailable:false,outputAvailable:false,
    configurationScope:'browser_manual_only',backgroundScanner:'helm_managed'});
});
test('S3 config UI exists with non-secret editable path controls',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const js=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(html,/id="saveS3Paths"/);
  assert.match(html,/id="runtimeInputLocation"(?![^>]*readonly)/);
  assert.match(html,/id="runtimeOutputLocation"(?![^>]*readonly)/);
  assert.match(js,/api\('storage\/test'/);
  assert.match(js,/storedS3Locations\(\)/);
  assert.match(html,/Save S3 Paths/);
});
test('live EKS application serves UI without S3 and rejects unapproved manual path tests',async()=>{
  const app=createAppServer({...approved,PORT:'0',PUBLIC_ORIGIN:'http://localhost:8080',
    S3_PROCESS_ENABLED:'false'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  try {
    const ready=await fetch(origin+'/readyz');
    assert.equal(ready.status,200);
    const config=await (await fetch(origin+'/api/config')).json();
    assert.equal(config.config.storagePolicy.inputAvailable,true);
    assert.equal(config.config.storagePolicy.outputAvailable,true);
    const forged=await fetch(origin+'/api/storage/test',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({inputUri:'s3://unapproved/01_Incoming/'})});
    assert.equal(forged.status,403);
    const info=await forged.json();
    assert.equal(info.error.code,'S3_LOCATION_FORBIDDEN');
  }finally {
    await new Promise(resolve=>app.server.close(resolve));
  }
});
