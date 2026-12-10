import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {Problem} from './accounts.mjs';

const supported=new Set(['openai','anthropic']);
const cap=48*1024*1024;
const trouble='The Designer connection is temporarily unavailable.';
const label=route=>route==='anthropic'?'Claude':'OpenAI';

export async function hostedProviders({accounts,adapter,readBody,masterKey,operator,limit=operator?.limit,request=fetch}){
  const vault=masterKey?accounts.providerVault(masterKey):null;
  const shared=masterKey?accounts.operatorProviderVault(masterKey):null;
  const tokens=new Map(),turns=new Map();
  const allowance=limit?accounts.operatorAllowance(limit):null;
  function offering(owner,route){
    const access=accounts.aiAccess(owner);
    return route==='managed'?access.operator:supported.has(route)&&Boolean(vault&&access.personal);
  }
  function operatorStatus(){
    const saved=shared?.status();
    if(saved)return {...saved,enabled:true,editable:true,source:'studio'};
    if(operator)return {route:operator.route||'openai',model:operator.model,enabled:true,editable:Boolean(shared),source:'server'};
    return {enabled:false,editable:Boolean(shared)};
  }
  function connectionStatus(owner,route){
    if(!offering(owner,route)){
      const message=route==='managed'?'Your Studio account needs permission to use Studio AI.':
        'Sign in to manage your personal AI connections.';
      return {available:false,status:message};
    }
    if(route==='managed'){
      const {enabled,route:provider,model}=operatorStatus();
      return enabled&&allowance?{available:true,model,status:'Studio AI is connected through '+label(provider)+' ('+model+').'}:
        {available:false,status:'Studio AI permission is enabled. An administrator still needs to connect a funded provider.'};
    }
    const saved=vault.status(owner,route);
    return {available:saved.connected,model:saved.model,status:saved.connected?'Your '+label(route)+' key is connected.':'Connect your '+label(route)+' API key in AI connections.'};
  }
  function operatorCredential(){
    const saved=shared?.read();
    if(saved)return saved;
    if(operator)return {...operator,route:operator.route||'openai'};
    throw new Problem(409,'An administrator still needs to connect a funded provider.');
  }
  function credential(owner,route){
    if(!offering(owner,route))throw new Problem(403,connectionStatus(owner,route).status);
    return route==='managed'?operatorCredential():{...vault.readForProvider(owner,route),route};
  }
  let concurrency=0,changing=false;
  async function providerReading(owner,route,payload){
    const cred=credential(owner,route);
    if(concurrency>=2)throw new Problem(429,'Designer is busy. Retry shortly.');
    concurrency++;
    try{
      if(route==='managed'){
        if(payload.tools?.length)throw new Problem(400,'Web research requires your own provider connection.');
        if(!allowance)throw new Problem(503,'Studio AI call limits are unavailable.');
        allowance.use(owner);
      }
      const result=await adapter.readPersonalProvider(cred.route,cred,payload,request);
      const provider=label(cred.route);
      return {...result,readerLabel:route==='managed'?'Studio AI · '+provider:provider};
    }finally{concurrency--;}
  }
  async function changeOperator(run){
    if(!shared)throw new Problem(503,'Studio’s encrypted provider storage is unavailable.');
    if(changing)throw new Problem(409,'A Studio AI connection change is already running.');
    changing=true;
    try{return await run();}
    finally{changing=false;}
  }
  async function testNewOperator(route,{code,model}){
    if(!supported.has(route))throw new Problem(400,'Choose OpenAI or Claude.');
    const ready=await adapter.checkPersonalProvider(route,{key:code,model},request);
    return adapter.testPersonalProvider(route,{key:code,model:ready.model},request);
  }
  const server=createServer(async(req,res)=>{
    const send=(status,value)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(value));
    };
    try{
      const project=tokens.get(req.headers['x-studio-bridge']),turn=project&&turns.get(project);
      if(req.url!=='/api/device/answer'||req.method!=='POST'||!turn||!turn.authorize())
        return send(403,{error:'Send from an authorized project conversation.'});
      let input;
      try{input=JSON.parse(await readBody(req,cap));}catch(error){if(error.status)throw error;throw new Problem(400,'Invalid Designer request.');}
      if(!input?.request||input.route!==turn.route||!turn.authorize()||turn.used)
        return send(403,{error:'This Designer request is unavailable.'});
      turn.used=true;
      return send(200,await providerReading(turn.owner,turn.route,input.request));
    }catch(error){return send(error.status||503,{error:error.status?error.message:trouble});}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const bridge='http://127.0.0.1:'+server.address().port;
  return {
    offering, operatorStatus,
    async readForAccount(owner,route,payload,current){
      if(!current())throw new Problem(403,'Sign in again to use this Designer connection.');
      const result=await providerReading(owner,route,payload);
      if(!current()||!offering(owner,route))throw new Problem(403,'This Designer connection changed. Check your current access.');
      return result;
    },
    register(project){
      const token=randomBytes(32).toString('base64url');
      tokens.set(token,project);
      return {env:{STUDIO_PROVIDER_BRIDGE_ORIGIN:bridge,STUDIO_AI_BRIDGE:token},close:()=>tokens.delete(token)};
    },
    async reading(project,owner,route,authorize,run){
      credential(owner,route);
      if(turns.has(project))throw new Problem(409,'Wait for the other Designer request.');
      turns.set(project,{owner,route,authorize,used:false});
      try{return await run();}
      finally{turns.delete(project);}
    },
    async settings(owner,{route,action,code,model},current=()=>true){
      if(!['status','connect','test','disconnect'].includes(action))throw new Problem(400,'Choose a connection action.');
      if(action==='status')return connectionStatus(owner,route);
      if(!offering(owner,route)||!current())throw new Problem(403,connectionStatus(owner,route).status);
      if(route==='managed')throw new Problem(400,'Studio AI is managed by your administrator.');
      if(action==='disconnect'){
        vault.clear(owner,route);
        return {available:false,status:'The provider was disconnected.'};
      }
      if(action==='test')return adapter.testPersonalProvider(route,credential(owner,route),request);
      const result=await adapter.checkPersonalProvider(route,{key:code,model},request);
      if(!current())throw new Problem(403,'Sign in again to save your connection.');
      vault.set(owner,route,{key:code,model:result.model});
      return result;
    },
    async operatorSettings(actor,{route,action,code,model},current){
      const requireAdmin=()=>{
        const access=accounts.access(actor);
        if(!current()||!access.admin||access.disabled)throw new Problem(403,'Administrator access required.');
      };
      requireAdmin();
      return changeOperator(async()=>{
        if(action==='disconnect'){
          shared.clear();
          return {status:'The saved Studio AI provider was disconnected.'};
        }
        if(action==='test'){
          const saved=operatorCredential();
          return await adapter.testPersonalProvider(saved.route,saved,request);
        }
        if(action!=='connect')throw new Problem(400,'Choose OpenAI or Claude.');
        const tested=await testNewOperator(route,{code,model});
        requireAdmin();
        shared.set(route,{key:code,model:tested.model});
        return tested;
      });
    },
    async bootstrapOperator(proofHash,expires,{route,code,model}){
      const authorize=()=>{
        if(Date.now()>=expires||!accounts.canBootstrapProvider(proofHash))
          throw new Problem(403,'Studio AI setup is unavailable.');
        if(operatorStatus().enabled)throw new Problem(409,'Studio AI already has a connection. Manage it in Studio.');
      };
      return changeOperator(async()=>{
        authorize();
        const tested=await testNewOperator(route,{code,model});
        authorize();
        accounts.saveBootstrappedProvider(proofHash,()=>shared.set(route,{key:code,model:tested.model}));
        return tested;
      });
    },
    close(){server.closeAllConnections();server.close();}
  };
}
