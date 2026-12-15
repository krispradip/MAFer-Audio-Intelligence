import test from 'node:test';
import assert from 'node:assert/strict';
import {awsRoleStatus,awsRoleOptions} from '../src/aws-role.js';
import {createAppServer} from '../src/server.js';

const region={AWS_REGION:'me-central-1'};
const irsa={...region,AWS_ROLE_ARN:'arn:aws:iam::111122223333:role/service-account',
  AWS_WEB_IDENTITY_TOKEN_FILE:'/var/run/secrets/eks.amazonaws.com/serviceaccount/token'};
const pod={...region,AWS_CONTAINER_CREDENTIALS_FULL_URI:'http://169.254.170.23/v1/credentials',
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:'/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token'};

test('EKS IRSA selects role token provider without static keys',()=>{
  assert.deepEqual(awsRoleStatus(irsa),{ready:true,mode:'irsa'});
  const options=awsRoleOptions(irsa);
  assert.equal(options.region,region.AWS_REGION);
  assert.equal(typeof options.credentials,'function');
  assert.equal(options.accessKeyId,undefined);
});
test('EKS Pod Identity selects container role provider without static keys',()=>{
  assert.deepEqual(awsRoleStatus(pod),{ready:true,mode:'eks_pod_identity'});
  assert.equal(typeof awsRoleOptions(pod).credentials,'function');
});
test('AWS static keys and credential profiles are rejected even with valid IRSA or Pod Identity',()=>{
  for(const identity of [irsa,pod]){
    for(const forbidden of [
      {AWS_ACCESS_KEY_ID:'do-not-use'},
      {AWS_SECRET_ACCESS_KEY:'do-not-use'},
      {AWS_SESSION_TOKEN:'do-not-use'},
      {AWS_PROFILE:'default'},
      {AWS_SHARED_CREDENTIALS_FILE:'/tmp/credentials'}
    ]){
      const env={...identity,...forbidden};
      assert.equal(awsRoleStatus(env).ready,false);
      assert.throws(()=>awsRoleOptions(env),{code:'AWS_ROLE_UNAVAILABLE'});
    }
  }
});
test('missing IAM role, ambiguous identity and missing AWS Region fail closed',()=>{
  assert.deepEqual(awsRoleStatus(region),{ready:false,mode:'eks_identity_missing'});
  assert.throws(()=>awsRoleOptions(region),{code:'AWS_ROLE_UNAVAILABLE'});
  assert.deepEqual(awsRoleStatus({...irsa,...pod}),{ready:false,mode:'ambiguous_eks_identity'});
  assert.throws(()=>awsRoleOptions({...irsa,...pod}),{code:'AWS_ROLE_UNAVAILABLE'});
  assert.throws(()=>awsRoleOptions({AWS_ROLE_ARN:irsa.AWS_ROLE_ARN,
    AWS_WEB_IDENTITY_TOKEN_FILE:irsa.AWS_WEB_IDENTITY_TOKEN_FILE}),{code:'AWS_REGION_MISSING'});
});

test('EKS app readiness does not depend on optional S3, IAM or APIM',()=>{
  const env={...irsa,S3_INPUT_BUCKET:'input',S3_OUTPUT_BUCKET:'output',
    S3_PROCESS_ENABLED:'false',TRANSCRIPTION_PROVIDER:'amazon',
    ANALYSIS_PROVIDER:'enterprise',ENTERPRISE_AI_ENDPOINT:'https://approved.invalid/openai/v1/chat/completions',
    ENTERPRISE_AI_API_KEY:'synthetic-test-key'};
  const configured=createAppServer(env).ready();
  assert.equal(configured.ready,true);
  assert.equal(configured.applicationReady,true);
  assert.equal(configured.transcriptionConfigured,true);
  assert.equal(configured.intelligenceConfigured,true);
  assert.equal(configured.awsIamConfigured,true);
  assert.equal(configured.awsAuthMode,'irsa');

  const noStorage=createAppServer({...env,S3_INPUT_BUCKET:'',S3_OUTPUT_BUCKET:''}).ready();
  assert.equal(noStorage.ready,true);
  assert.equal(noStorage.s3Configured,false);
  assert.equal(noStorage.transcriptionConfigured,false);
  assert.equal(noStorage.intelligenceConfigured,true);

  const noRole=createAppServer({...env,AWS_ROLE_ARN:'',AWS_WEB_IDENTITY_TOKEN_FILE:''}).ready();
  assert.equal(noRole.ready,true);
  assert.equal(noRole.transcriptionConfigured,false);
  assert.equal(noRole.awsAuthMode,'eks_identity_missing');

  const noAPIM=createAppServer({...env,ENTERPRISE_AI_API_KEY:''}).ready();
  assert.equal(noAPIM.ready,true);
  assert.equal(noAPIM.intelligenceConfigured,false);
  assert.equal(noAPIM.transcriptionConfigured,true);

  const staticKey=createAppServer({...env,AWS_ACCESS_KEY_ID:'reject'}).ready();
  assert.equal(staticKey.ready,true);
  assert.equal(staticKey.transcriptionConfigured,false);
  assert.equal(staticKey.awsAuthMode,'static_keys_forbidden');
});

test('application starts with disabled scanner before central storage settings are loaded',()=>{
  const env={...irsa,S3_INPUT_BUCKET:'',S3_OUTPUT_BUCKET:'',S3_PROCESS_ENABLED:'true'};
  const app=createAppServer(env);
  assert.equal(app.ready().ready,true);
  assert.equal(app.processor.state.ready,false);
  assert.equal(app.processor.state.status,'disabled');
});

test('/readyz returns HTTP 200 without S3 or APIM while status explains missing providers',async()=>{
  const app=createAppServer({PORT:'0',PUBLIC_ORIGIN:'http://localhost:8080',S3_PROCESS_ENABLED:'false'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  try{
    const port=app.server.address().port;
    const response=await fetch('http://127.0.0.1:'+port+'/readyz');
    assert.equal(response.status,200);
    const data=await response.json();
    assert.equal(data.ready,true);
    assert.equal(data.s3Configured,false);
    assert.equal(data.transcriptionConfigured,false);
    assert.equal(data.intelligenceConfigured,false);
    const asset=await fetch('http://127.0.0.1:'+port+'/');
    assert.equal(asset.status,200);
    assert.match(await asset.text(),/Audio Intelligence/i);
  }finally{
    await new Promise(resolve=>app.server.close(resolve));
  }
});
