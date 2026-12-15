import {SSMClient,GetParameterCommand,PutParameterCommand} from '@aws-sdk/client-ssm';
import {awsRoleOptions} from './aws-role.js';

const EMPTY=Object.freeze({inputUri:'',outputUri:'',scanEnabled:false});
const NAME=/^\/[a-zA-Z0-9_.\/-]{2,700}$/;
function error(message,code='STORAGE_SETTINGS_UNAVAILABLE',status=503){
  return Object.assign(new Error(message),{code,status});
}
export function cleanStorageSettings(value) {
  if(!value||typeof value!=='object'||Array.isArray(value))
    throw error('Invalid storage settings payload.','INVALID_STORAGE_SETTINGS',422);
  const keys=Object.keys(value);
  if(keys.some(k=>!['inputUri','outputUri','scanEnabled'].includes(k)))
    throw error('Unrecognized storage settings property.','INVALID_STORAGE_SETTINGS',422);
  const inputUri=typeof value.inputUri==='string'?value.inputUri.trim():'';
  const outputUri=typeof value.outputUri==='string'?value.outputUri.trim():'';
  if(typeof value.scanEnabled!=='boolean')
    throw error('scanEnabled must be a boolean.','INVALID_STORAGE_SETTINGS',422);
  if(inputUri.length>950||outputUri.length>950)
    throw error('S3 path is too long.','INVALID_STORAGE_SETTINGS',422);
  if(value.scanEnabled&&(!inputUri||!outputUri))
    throw error('Both S3 paths are required before enabling automatic scanning.','INVALID_STORAGE_SETTINGS',422);
  return {inputUri,outputUri,scanEnabled:value.scanEnabled};
}
export function createCentralStorageStore(env=process.env,{client}={}) {
  const parameter=String(env.STORAGE_SSM_PARAMETER_NAME||'').trim();
  if(parameter&&(!NAME.test(parameter)||parameter.includes('//')||parameter.includes('..')))
    throw error('Invalid STORAGE_SSM_PARAMETER_NAME.','STORAGE_SETTINGS_INVALID',503);
  let service=client||null;
  let cache=null,expires=0,flight=null;
  const ttl=Number(env.STORAGE_CACHE_TTL_MS||3000);
  function ssm(){
    if(!service)service=new SSMClient({...awsRoleOptions(env),maxAttempts:2});
    return service;
  }
  async function loadFresh(){
    if(!parameter)return {settings:{...EMPTY},status:'not_configured',source:'ssm'};
    try{
      const raw=await ssm().send(new GetParameterCommand({Name:parameter}));
      const data=cleanStorageSettings(JSON.parse(raw.Parameter?.Value||'null'));
      return {settings:data,status:'configured',source:'ssm'};
    }catch(e){
      if(e.name==='ParameterNotFound')
        return {settings:{...EMPTY},status:'empty',source:'ssm'};
      if(e.code==='INVALID_STORAGE_SETTINGS')
        throw error('Stored storage settings are invalid; contact DevOps.','STORAGE_SETTINGS_INVALID');
      throw error('Central storage configuration could not be read.','STORAGE_SETTINGS_UNAVAILABLE');
    }
  }
  return {
    async get({refresh=false}={}){
      if(!refresh&&cache&&Date.now()<expires)return cache;
      if(flight)return flight;
      flight=loadFresh().then(x=>{
        cache=x;expires=Date.now()+Math.max(500,Math.min(10000,ttl));return x;
      }).finally(()=>{flight=null;});
      return flight;
    },
    async save(candidate){
      if(!parameter)
        throw error('Central storage configuration is not yet enabled by DevOps.','STORAGE_SETTINGS_UNAVAILABLE');
      const settings=cleanStorageSettings(candidate);
      try{
        await ssm().send(new PutParameterCommand({
          Name:parameter,Type:'String',Value:JSON.stringify(settings),Overwrite:true,
          Description:'Genesys Transcription Service centrally managed storage settings'
        }));
      }catch{
        throw error('Saving central storage configuration failed. Check IAM ssm:PutParameter access.');
      }
      const result={settings,status:'configured',source:'ssm'};
      cache=result;expires=Date.now()+Math.max(500,Math.min(10000,ttl));
      return result;
    },
    close(){if(!client)service?.destroy?.();}
  };
}
