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

test('EKS readiness demands role identity, S3 settings and enterprise APIM independently',()=>{
  const env={...irsa,S3_INPUT_BUCKET:'input',S3_OUTPUT_BUCKET:'output',
    S3_PROCESS_ENABLED:'false',TRANSCRIPTION_PROVIDER:'amazon',
    ANALYSIS_PROVIDER:'enterprise',ENTERPRISE_AI_ENDPOINT:'https://approved.invalid/openai/v1/chat/completions',
    ENTERPRISE_AI_API_KEY:'synthetic-test-key'};
  const configured=createAppServer(env).ready();
  assert.equal(configured.ready,true);
  assert.equal(configured.awsIamConfigured,true);
  assert.equal(configured.awsAuthMode,'irsa');
  const noRole=createAppServer({...env,AWS_ROLE_ARN:'',AWS_WEB_IDENTITY_TOKEN_FILE:''}).ready();
  assert.equal(noRole.ready,false);
  assert.equal(noRole.awsAuthMode,'eks_identity_missing');
  const staticKey=createAppServer({...env,AWS_ACCESS_KEY_ID:'reject'}).ready();
  assert.equal(staticKey.ready,false);
  assert.equal(staticKey.awsAuthMode,'static_keys_forbidden');
});
