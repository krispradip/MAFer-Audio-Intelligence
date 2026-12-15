import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {supportedAudioKey} from '../src/genesys-s3-layout.js';
import {candidateGenesysMetadataKeys,matchesGenesysMetadata,normalizedGenesysMetadata}
  from '../src/genesys-recording-metadata.js';
import {isOpusFile,isOggOpusHeader,encodedCopySource} from '../src/opus-media.js';
import {amazonTranscribeS3} from '../src/aws-transcribe.js';
import {sourceMetadata} from '../src/s3-processor.js';

const conversation='05f0c788-457d-4e17-bcdc-e8c52d0a2e12';
const recording='d63cfa22-67cd-4c87-9b0d-f0c51d127856';
const directory='f075b438-943c-489a-8749-8a2cc477617d/year=2026/month=11/day=11/hour=0/conversation_id='+conversation+'/';
const audioKey=directory+recording+'.opus';
const specific=audioKey+'_metadata.json';
function oggHeader(){
  const data=Buffer.alloc(96);
  data.write('OggS',0,'ascii');data.write('OpusHead',28,'ascii');
  return data;
}
const example={
  conversationId:conversation,recordingId:recording,
  organizationId:'f075b438-943c-489a-8749-8a2cc477617d',
  mediaType:'Call',mediaSubtype:'Trunk',provider:'edge',
  durationMs:49733,initialDirection:'inbound',
  startTime:'2026-11-11T00:03:00.000Z',
  endTime:'2026-11-11T00:03:49.733Z',
  userIds:['agent-user-id'],queueIds:['queue-id'],
  languageIds:['en-US'],filePath:audioKey
};
test('Genesys .opus audio is discovered; opus_metadata.json is never treated as audio',()=>{
  assert.equal(supportedAudioKey(audioKey),true);
  assert.equal(supportedAudioKey(directory+recording+'.ogg'),true);
  assert.equal(supportedAudioKey(specific),false);
  assert.equal(supportedAudioKey(directory+'opus_metadata.json'),false);
  assert.equal(isOpusFile(audioKey),true);
  assert.equal(isOpusFile(specific),false);
});
test('pair metadata by recording name, and refuse unrelated generic batch metadata',()=>{
  const keys=candidateGenesysMetadataKeys(audioKey);
  assert.equal(keys[0],specific);
  assert.ok(keys.includes(directory+'opus_metadata.json'));
  assert.ok(matchesGenesysMetadata(example,audioKey,specific,conversation));
  assert.ok(matchesGenesysMetadata(example,audioKey,directory+'opus_metadata.json',conversation));
  assert.equal(matchesGenesysMetadata({...example,recordingId:'another-id'},
    audioKey,specific,conversation),false);
  assert.equal(matchesGenesysMetadata({...example,conversationId:'wrong-conversation-id'},
    audioKey,specific,conversation),false);
  const unkeyed={conversationId:conversation,mediaType:'Call'};
  assert.equal(matchesGenesysMetadata(unkeyed,audioKey,directory+'opus_metadata.json',conversation),false);
  const normalized=normalizedGenesysMetadata(example,conversation);
  assert.equal(normalized.recordingDurationMs,49733);
  assert.equal(normalized.direction,'inbound');
  assert.deepEqual(normalized.queueIds,['queue-id']);
  assert.equal(normalized.recordingId,recording);
});
test('scanner reads .opus_metadata.json and uses exact Genesys metadata fields',async()=>{
  const requested=[];
  const fakeS3={async send(command){
    const key=command.input.Key;requested.push(key);
    if(key!==specific)throw Object.assign(new Error('Missing'),{name:'NoSuchKey',$metadata:{httpStatusCode:404}});
    return {Body:{async transformToString(){return JSON.stringify(example);}}};
  }};
  const value=await sourceMetadata(fakeS3,'external-genesys-cloud-2',audioKey);
  assert.deepEqual(requested,[specific]);
  assert.equal(value.conversationId,conversation);
  assert.equal(value.recordingId,recording);
  assert.equal(value.recordingDurationMs,49733);
  assert.equal(value.metadataAssociation,'matched');
  assert.equal(value.metadataKey,specific);
  assert.equal(value.agentName,''); // User ID is not a verified display name.
  assert.deepEqual(value.s3Partition,{year:'2026',month:'11',day:'11',hour:'0'});
});
test('Ogg/Opus magic bytes validated; no rename for non-Ogg Opus',()=>{
  assert.equal(isOggOpusHeader(oggHeader()),true);
  assert.equal(isOggOpusHeader(Buffer.from('NOT_AN_OGG_CONTAINER')),false);
  assert.equal(isOggOpusHeader(Buffer.from('OggS'+'.'.repeat(85))),false);
  assert.ok(encodedCopySource('bucket',directory+'file name.opus').endsWith('file%20name.opus'));
});
test('Amazon Transcribe stages verified Opus in output S3, sends MediaFormat ogg and cleans copy',async()=>{
  const commands=[];
  const base='audiotranscription outputs/'+directory+'run-examplehash';
  const fakeS3={
    async send(command){
      commands.push({name:command.constructor.name,input:command.input});
      if(command.constructor.name==='GetObjectCommand'&&command.input.Range)
        return {Body:{async transformToByteArray(){return oggHeader();}}};
      if(command.constructor.name==='GetObjectCommand')
        return {Body:{async transformToString(){return JSON.stringify({
          results:{items:[{type:'pronunciation',start_time:'0.0',end_time:'0.8',
            speaker_label:'spk_0',alternatives:[{content:'hello'}]}]}
        });}}};
      if(['CopyObjectCommand','DeleteObjectCommand'].includes(command.constructor.name))return {};
      throw Error('Unexpected S3 command '+command.constructor.name);
    }
  };
  const fakeTranscribe={
    async send(command){
      commands.push({name:command.constructor.name,input:command.input});
      if(command.constructor.name==='StartTranscriptionJobCommand')return {};
      if(command.constructor.name==='GetTranscriptionJobCommand')
        return {TranscriptionJob:{TranscriptionJobStatus:'COMPLETED',LanguageCode:'en-US'}};
      throw Error('Unexpected Transcribe command');
    }
  };
  const env={S3_OUTPUT_BUCKET:'external-genesys-cloud-2',
    S3_OUTPUT_PREFIX:'audiotranscription outputs/',TRANSCRIBE_LANGUAGE_MODE:'auto'};
  const result=await amazonTranscribeS3({
    inputBucket:'external-genesys-cloud-2',inputKey:audioKey,env,
    outputKeyPrefix:base,clients:{s3:fakeS3,transcribe:fakeTranscribe,region:'eu-west-1'}
  });
  assert.equal(result.segments[0].text,'hello');
  assert.equal(result.provider.sourceEncoding,'ogg-opus');
  const copy=commands.find(x=>x.name==='CopyObjectCommand');
  assert.ok(copy);
  assert.equal(copy.input.Bucket,'external-genesys-cloud-2');
  assert.ok(copy.input.Key.startsWith(base+'/_transcribe_inputs/'));
  assert.match(copy.input.Key,/\.ogg$/);
  assert.equal(copy.input.ContentType,'audio/ogg');
  const job=commands.find(x=>x.name==='StartTranscriptionJobCommand');
  assert.equal(job.input.MediaFormat,'ogg');
  assert.ok(job.input.Media.MediaFileUri.includes('_transcribe_inputs'));
  const deletion=commands.find(x=>x.name==='DeleteObjectCommand');
  assert.equal(deletion.input.Key,copy.input.Key);
  assert.notEqual(deletion.input.Key,audioKey);
});
test('unsupported/raw/encrypted Opus is rejected before transcription or copy',async()=>{
  const calls=[];
  const fakeS3={async send(cmd){
    calls.push(cmd.constructor.name);
    return {Body:{async transformToByteArray(){return Buffer.from('encrypted audio');}}};
  }};
  const fakeTranscribe={async send(){calls.push('Transcribe');throw Error('should not transcribe');}};
  await assert.rejects(amazonTranscribeS3({
    inputBucket:'test',inputKey:audioKey,outputBucket:'test-out',
    outputKeyPrefix:'outputs/',env:{},clients:{s3:fakeS3,transcribe:fakeTranscribe,region:'eu-west-1'}
  }),{code:'OPUS_CONTAINER_UNSUPPORTED'});
  assert.deepEqual(calls,['GetObjectCommand']);
});
test('UI and worker allow manual/local Opus upload',async()=>{
  const files=['../worker.mjs','../public/app.js','../public/index.html','../public/local-folders.js'];
  for(const path of files){
    const source=await readFile(new URL(path,import.meta.url),'utf8');
    assert.match(source,/opus/);
  }
});
