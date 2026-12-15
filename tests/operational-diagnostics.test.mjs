import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createDiagnosticEvents,operationalStatus,operationComponent} from '../src/diagnostic-events.js';
import {createAppServer} from '../src/server.js';

test('diagnostic logger does not copy upstream error messages, keys or customer data',()=>{
  const output=[];
  const sink={error:s=>output.push(s),warn:s=>output.push(s),info:s=>output.push(s)};
  let current=Date.parse('2026-12-15T08:00:00Z');
  const diagnostics=createDiagnosticEvents({maxEvents:25,now:()=>current,write:sink});
  const input={level:'error',component:'apim',code:'HTTP_502',
    httpStatus:502,message:'Customer +971508889999 API key EXAMPLE_SECRET',
    conversationId:'private-recording'};
  diagnostics.record(input);
  const snap=diagnostics.snapshot();
  assert.equal(snap.lastHourErrors,1);
  assert.equal(snap.events[0].component,'apim');
  for(const forbidden of ['EXAMPLE_SECRET','+971508889999','private-recording']){
    assert.equal(JSON.stringify(snap).includes(forbidden),false);
    assert.equal(output.join('').includes(forbidden),false);
  }
  assert.equal(JSON.parse(output[0]).event,'mafer_operational_diagnostic');
  current+=61*60*1000;
  assert.equal(diagnostics.snapshot().lastHourErrors,0);
  for(let i=0;i<40;i++)diagnostics.record({component:'api',code:'UNKNOWN_API_FAILURE'});
  assert.equal(diagnostics.snapshot({limit:100}).events.length,25);
});
test('optional S3 is a warning; central store or scanner outage is a failure',()=>{
  const healthy=operationalStatus({central:{status:'empty'},
    integrations:{intelligenceConfigured:true,s3Configured:false,awsIamConfigured:false},
    scanner:{status:'disabled'},logs:{lastHourErrors:0}});
  assert.equal(healthy.level,'warning');
  assert.deepEqual(healthy.activeFailures,[]);
  const failure=operationalStatus({central:{status:'unavailable'},
    integrations:{intelligenceConfigured:true,s3Configured:true,awsIamConfigured:false},
    scanner:{status:'error'},logs:{lastHourErrors:2}});
  assert.equal(failure.level,'error');
  assert.ok(failure.activeFailures.length>=2);
  assert.equal(failure.recentFailures,2);
  assert.equal(operationComponent('/api/transcribe'),'transcription');
  assert.equal(operationComponent('/api/analyze'),'apim');
});
test('Operations and Health includes badge, event log and refresh diagnostics wiring',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(html,/id="opsOverallBadge"/);
  assert.match(html,/id="opsEventLog"/);
  assert.match(html,/id="opsFailuresCount"/);
  assert.match(app,/renderServiceDiagnostics\(data\)/);
  assert.match(app,/unavailableDiagnosticPanel\(\)/);
  assert.match(app,/fetch\('\/api\/diagnostics'/);
});
test('a failed API request appears in shared backend diagnostics without exposing request data',async()=>{
  const silent={error(){},warn(){},info(){}};
  const diagnostics=createDiagnosticEvents({write:silent});
  const store={async get(){return {settings:{inputUri:'',outputUri:'',scanEnabled:false},
    status:'empty',source:'ssm'};},async save(){throw Error('Should not save');},close(){}};
  const app=createAppServer({PORT:'0',PUBLIC_ORIGIN:'http://localhost:8080',
    CONFIG_ADMIN_TOKEN:'synthetic-admin-test-only',S3_PROCESS_ENABLED:'false',
    ANALYSIS_PROVIDER:'enterprise',ANALYSIS_MODEL:'gpt-4o'},{store,diagnostics});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  try{
    const response=await fetch(origin+'/api/storage/settings',{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({inputUri:'s3://secret-bucket/01_Incoming/private-id',
        outputUri:'',scanEnabled:false})});
    assert.equal(response.status,403);
    const diagnosticsResponse=await fetch(origin+'/api/diagnostics');
    assert.equal(diagnosticsResponse.status,200);
    const data=await diagnosticsResponse.json();
    assert.equal(data.app.ready,true);
    assert.equal(data.logs.lastHourWarnings,1);
    assert.equal(data.logs.events[0].code,'ADMIN_AUTH_REQUIRED');
    assert.equal(data.logs.events[0].httpStatus,403);
    assert.equal(data.logs.events[0].component,'storage');
    assert.equal(JSON.stringify(data.logs).includes('secret-bucket'),false);
    assert.ok(data.health.notices.some(n=>/S3/.test(n)));
    assert.equal(data.health.level,'warning');
    const operationResponse=await fetch(origin+'/api/operations');
    assert.equal(operationResponse.status,200);
    const operation=await operationResponse.json();
    assert.equal(operation.logs.events[0].code,'ADMIN_AUTH_REQUIRED');
    assert.equal(operation.health.recentFailures,0);
    const ready=await fetch(origin+'/readyz');
    assert.equal(ready.status,200);
  }finally{app.stop();await new Promise(resolve=>app.server.close(resolve));}
});
