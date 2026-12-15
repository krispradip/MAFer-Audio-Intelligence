import test from 'node:test';
import assert from 'node:assert/strict';
import {enterpriseChatJSON, APIM_APPLICATION_TAG, tokenUsageEvent} from '../src/enterprise-ai.js';

test('service tag is stable and token counters never substitute zero for missing usage',()=>{
  assert.equal(APIM_APPLICATION_TAG,'genesys-transcription-service');
  const event=tokenUsageEvent('speaker-identification','gpt-4o',null);
  assert.equal(event.application,'genesys-transcription-service');
  assert.equal(event.usageReported,false);
  assert.equal(event.totalTokens,null);
  assert.equal(event.promptTokens,null);
  assert.equal(event.completionTokens,null);
  assert.equal(event.cachedPromptTokens,null);
});
test('speaker inference and interaction analysis use same approved APIM credential but distinct operation tags',async()=>{
  const oldFetch=globalThis.fetch,oldInfo=console.info;
  const entries=[],calls=[];
  const endpoint='https://apim.example.org/foundry-customer-care-prod/openai/v1/chat/completions';
  const env={ENTERPRISE_AI_ENDPOINT:endpoint,ENTERPRISE_AI_API_KEY:'test-shared-apim-secret'};
  try{
    console.info=line=>entries.push(JSON.parse(line));
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,endpoint);
      assert.equal(init.headers['api-key'],env.ENTERPRISE_AI_API_KEY);
      assert.equal(init.headers['x-maf-app-id'],'genesys-transcription-service');
      assert.equal(init.headers.Authorization,undefined);
      assert.equal(init.headers['x-maf-ai-operation'],calls.length===0?'speaker-identification':'interaction-analysis');
      calls.push({headers:init.headers,body:init.body});
      return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'{"summary":"analyzed"}'}}],
        usage:{prompt_tokens:120,completion_tokens:32,total_tokens:152,prompt_tokens_details:{cached_tokens:20}}}),
      {status:200,headers:{'content-type':'application/json'}});
    };
    for(const operation of ['speaker-identification','interaction-analysis']){
      const value=await enterpriseChatJSON({env,model:'gpt-4o',system:'System prompt',user:{dialogue:'private customer transcript'},
        maxTokens:200,operation});
      assert.equal(value.summary,'analyzed');
    }
  }finally{
    globalThis.fetch=oldFetch;
    console.info=oldInfo;
  }
  assert.equal(calls.length,2);
  assert.equal(entries.length,2);
  assert.deepEqual(entries.map(x=>x.operation),['speaker-identification','interaction-analysis']);
  for(const record of entries){
    assert.equal(record.application,'genesys-transcription-service');
    assert.equal(record.model,'gpt-4o');
    assert.equal(record.usageReported,true);
    assert.equal(record.promptTokens,120);
    assert.equal(record.completionTokens,32);
    assert.equal(record.totalTokens,152);
    assert.equal(record.cachedPromptTokens,20);
    assert.ok(!JSON.stringify(record).includes('private customer'));
    assert.ok(!JSON.stringify(record).includes('test-shared-apim-secret'));
  }
});
test('a completed APIM request with a truncated model response still reports charged token usage',async()=>{
  const oldFetch=globalThis.fetch,oldInfo=console.info;
  const entries=[];
  try{
    console.info=line=>entries.push(JSON.parse(line));
    globalThis.fetch=async()=>new Response(JSON.stringify({
      choices:[{finish_reason:'length',message:{content:'{"summary":"incomplete"}}'}}],
      usage:{prompt_tokens:95,completion_tokens:10,total_tokens:105}
    }),{status:200,headers:{'content-type':'application/json'}});
    await assert.rejects(enterpriseChatJSON({
      env:{ENTERPRISE_AI_ENDPOINT:'https://apim.example.org/openai/v1/chat/completions',
        ENTERPRISE_AI_API_KEY:'synthetic-test-key'},
      model:'gpt-4o',system:'system',user:{},operation:'interaction-analysis'
    }),/incomplete|truncated/i);
  }finally{
    globalThis.fetch=oldFetch;console.info=oldInfo;
  }
  assert.equal(entries.length,1);
  assert.equal(entries[0].totalTokens,105);
});
