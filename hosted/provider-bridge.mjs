import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {Problem} from './accounts.mjs';

const supported=new Set(['openai','anthropic']);
const cap=48*1024*1024;
const trouble='The Designer connection is temporarily unavailable.';
export async function hostedProviders({accounts,adapter,readBody,masterKey,operator,request=fetch}){
  const vault=masterKey?accounts.providerVault(masterKey):null;
  const tokens=new Map(),turns=new Map();
  const allowance=operator?accounts.operatorAllowance(operator.limit):null;
  function available(owner,route){
    const access=accounts.aiAccess(owner);
    return route==='managed'?Boolean(operator&&access.operator):supported.has(route)&&Boolean(vault&&access.personal);
  }
  function credential(owner,route){
    if(!available(owner,route))throw new Problem(403,'This Studio account does not have access to this connection.');
    return route==='managed'?operator:vault.readForProvider(owner,route);
  }
  let concurrency=0;
  async function providerReading(owner,route,payload){
    const cred=credential(owner,route);
    if(concurrency>=2)throw new Problem(429,'Designer is busy. Retry shortly.');
    concurrency++;
    try{
      if(route==='managed'){
        if(payload.tools?.length)throw new Problem(400,'Web research requires your own provider connection.');
        allowance.use(owner);
      }
      return await adapter.readPersonalProvider(route==='managed'?'openai':route,cred,payload,request);
    }finally{concurrency--;}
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
    available,
    register(project){
      const token=randomBytes(32).toString('base64url');
      tokens.set(token,project);
      return {env:{STUDIO_PROVIDER_BRIDGE_ORIGIN:bridge,STUDIO_AI_BRIDGE:token},close:()=>tokens.delete(token)};
    },
    async reading(project,owner,route,authorize,run){
      if(!available(owner,route))throw new Problem(403,'This Studio account does not have access to this connection.');
      if(turns.has(project))throw new Problem(409,'Wait for the other Designer request.');
      turns.set(project,{owner,route,authorize,used:false});
      try{return await run();}
      finally{turns.delete(project);}
    },
    async settings(owner,{route,action,code,model}){
      if(!['status','connect','test','disconnect'].includes(action))throw new Problem(400,'Choose a connection action.');
      if(!available(owner,route)){
        if(action==='status')return {available:false,status:'Ask your Studio administrator to enable this connection.'};
        throw new Problem(403,'This Studio account does not have access to this connection.');
      }
      if(route==='managed'){
        if(action!=='status')throw new Problem(400,'Studio AI is managed by your administrator.');
        return {available:true,status:'Studio AI access is enabled for this account.'};
      }
      if(action==='status'){
        const saved=vault.status(owner,route);
        return {available:saved.connected,model:saved.model,status:saved.connected?'This account has a saved connection.':'Enter your provider key to connect.'};
      }
      if(action==='disconnect'){
        vault.clear(owner,route);
        return {available:false,status:'The provider was disconnected.'};
      }
      if(action==='test')return adapter.testPersonalProvider(route,credential(owner,route),request);
      const result=await adapter.checkPersonalProvider(route,{key:code,model},request);
      vault.set(owner,route,{key:code,model:result.model});
      return result;
    },
    close(){server.closeAllConnections();server.close();}
  };
}
