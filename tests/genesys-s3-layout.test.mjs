import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {conversationIdFromS3Key,genesysDateParts,mirroredS3OutputPrefix,
  supportedAudioKey,s3FailureMarkerPath} from '../src/genesys-s3-layout.js';
import {parseS3Uri,applyCentralStorage,validateCentralStorage} from '../src/storage-config.js';
import {operationalStatus} from '../src/diagnostic-events.js';

const tenant='f075b438-943c-489a-8749-8a2cc477617d';
const conversation='05f0c788-457d-4e17-bcdc-e8c52d0a2e12';
const audio=tenant+'/year=2026/month=11/day=11/hour=0/conversation_id='+conversation+'/recording.ogg';
const inputPrefix=tenant+'/';
const outputPrefix='audiotranscription outputs/';
test('Genesys Cloud nested S3 paths are recognized without needing a single call path',()=>{
  assert.equal(conversationIdFromS3Key(audio),conversation);
  assert.deepEqual(genesysDateParts(audio),{year:'2026',month:'11',day:'11',hour:'0'});
  assert.equal(conversationIdFromS3Key(tenant+'/year=2026/day=11/recording.wav'),null);
  for(const extension of ['ogg','wav','mp3','mp4','flac','webm','m4a','aac','amr'])
    assert.equal(supportedAudioKey('p/file.'+extension),true);
  for(const extension of ['json','txt','csv'])
    assert.equal(supportedAudioKey('p/file.'+extension),false);
});
test('output mirrors tenant/year/month/day/hour/conversation_id under exact output master',()=>{
  const args={inputKey:audio,inputPrefix,outputPrefix,runId:'cfa8b0e2a99433ed'};
  const result=mirroredS3OutputPrefix(args);
  assert.equal(result,'audiotranscription outputs/'+tenant+
    '/year=2026/month=11/day=11/hour=0/conversation_id='+conversation+
    '/run-cfa8b0e2a99433ed');
  assert.equal(s3FailureMarkerPath(args),result+'/failure.json');
  assert.throws(()=>mirroredS3OutputPrefix({...args,inputKey:'other-prefix/file.ogg'}),
    {code:'S3_SOURCE_OUTSIDE_PREFIX'});
  assert.throws(()=>mirroredS3OutputPrefix({...args,runId:'invalid/../key'}),
    {code:'S3_OUTPUT_RUN_INVALID'});
});
test('same-bucket input/output with non-overlapping prefixes and spaces passes validation',()=>{
  const inputUri='s3://external-genesys-cloud-2/'+tenant+'/';
  const outputUri='s3://external-genesys-cloud-2/audiotranscription outputs/';
  assert.equal(parseS3Uri(outputUri).prefix,'audiotranscription outputs/');
  const env={S3_INPUT_BUCKET:'external-genesys-cloud-2',
    S3_INPUT_PREFIX:inputPrefix,S3_OUTPUT_BUCKET:'external-genesys-cloud-2',
    S3_OUTPUT_PREFIX:outputPrefix,S3_PROCESS_ENABLED:'false'};
  const validated=validateCentralStorage(env,{inputUri,outputUri,scanEnabled:true});
  assert.equal(validated.outputUri,outputUri);
  assert.equal(applyCentralStorage(env,{status:'configured',settings:validated}).S3_PROCESS_ENABLED,'true');
  const helmFallback=applyCentralStorage(env,{status:'empty',settings:{inputUri:'',outputUri:'',scanEnabled:false}});
  assert.equal(helmFallback.S3_INPUT_PREFIX,inputPrefix);
  assert.equal(helmFallback.S3_OUTPUT_PREFIX,outputPrefix);
  assert.equal(helmFallback.S3_PROCESS_ENABLED,'false');
  assert.throws(()=>validateCentralStorage(
    {...env,S3_ALLOWED_OUTPUT_PREFIXES:tenant+'/'},
    {inputUri,outputUri:'s3://external-genesys-cloud-2/'+tenant+'/nested/',scanEnabled:true}),
    {code:'S3_PATH_INVALID'});
});
test('non-audio JSON objects produce visible operational attention instead of silent success',async()=>{
  const health=operationalStatus({central:{status:'configured'},
    integrations:{intelligenceConfigured:true,s3Configured:true,awsIamConfigured:true},
    scanner:{enabled:true,status:'idle',scannedObjects:2,audioObjects:0,nonAudioObjects:2},
    logs:{lastHourErrors:0}});
  assert.equal(health.level,'warning');
  assert.match(health.notices.join(' '),/JSON/);
  const scanner=await readFile(new URL('../src/s3-processor.js',import.meta.url),'utf8');
  const ui=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(scanner,/ContinuationToken/);
  assert.match(scanner,/S3_SCAN_MAX_KEYS/);
  assert.match(scanner,/s3FailureMarkerPath\(/);
  assert.match(ui,/non-audio files/);
  assert.match(ui,/audiotranscription outputs/);
});
