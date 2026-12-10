/**
 * Corporate EKS AWS authentication only.
 * IRSA and EKS Pod Identity provide short-lived credentials automatically.
 * No static AWS access keys, shared profiles, EC2 node-role fallbacks or secrets.
 */
import {fromTokenFile,fromContainerMetadata} from '@aws-sdk/credential-providers';

export function awsRoleStatus(env={}){
  if(env.AWS_ACCESS_KEY_ID||env.AWS_SECRET_ACCESS_KEY||env.AWS_SESSION_TOKEN)
    return {ready:false,mode:'static_keys_forbidden'};
  if(env.AWS_PROFILE||env.AWS_SHARED_CREDENTIALS_FILE)
    return {ready:false,mode:'shared_credentials_forbidden'};
  const irsa=Boolean(env.AWS_ROLE_ARN&&env.AWS_WEB_IDENTITY_TOKEN_FILE);
  const pod=Boolean(env.AWS_CONTAINER_CREDENTIALS_FULL_URI&&env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE);
  if(irsa&&pod)return {ready:false,mode:'ambiguous_eks_identity'};
  if(irsa)return {ready:true,mode:'irsa'};
  if(pod)return {ready:true,mode:'eks_pod_identity'};
  return {ready:false,mode:'eks_identity_missing'};
}

export function awsRoleOptions(env={}){
  const region=env.AWS_REGION||env.AWS_DEFAULT_REGION;
  if(!region)throw Object.assign(new Error('AWS_REGION is required.'),{code:'AWS_REGION_MISSING'});
  const status=awsRoleStatus(env);
  if(!status.ready)throw Object.assign(
    new Error('AWS IAM workload identity is not configured: '+status.mode),
    {code:'AWS_ROLE_UNAVAILABLE'});
  // Explicit provider avoids the SDK's default-chain fallback to static keys
  // or the underlying EKS worker node's EC2 instance profile.
  const credentials=status.mode==='irsa'
    ?fromTokenFile({roleArn:env.AWS_ROLE_ARN,webIdentityTokenFile:env.AWS_WEB_IDENTITY_TOKEN_FILE,
      clientConfig:{region}})
    :fromContainerMetadata({timeout:2000,maxRetries:2});
  return {region,credentials};
}
