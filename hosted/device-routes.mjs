const prefix='/api/device-sync';
const theirUuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const issue=(status,message)=>Object.assign(new Error(message),{status});

// Windows uses a scoped bearer token. Browser sign-in cookies never authorize this route.
export function deviceRoutes({devices,storage,libraries,designer,publication,readBody,uploadLimit}){
  return async function route({request,url,reply}){
    if(!url.pathname.startsWith(prefix+'/'))return false;
    if(request.headers.origin)throw issue(403,'Connect from the Windows Studio dashboard.');
    const path=url.pathname.slice(prefix.length),method=request.method;
    if(path==='/connect'&&method==='POST'){
      if(request.headers['content-type']!=='application/json')throw issue(415,'Send the device connection form.');
      let input;
      try{input=JSON.parse(await readBody(request,4096));}catch(error){if(error.status)throw error;throw issue(400,'Invalid device connection form.');}
      const result=devices.redeem(input?.code,input?.label,input?.purpose);
      if(!result)throw issue(403,'The one-time code is invalid, expired, or no longer authorized.');
      reply(201,'application/json',JSON.stringify(result));
      return true;
    }
    function authenticate(){
      const header=request.headers.authorization;
      const principal=devices.authenticate(header?.startsWith('Bearer ')?header.slice(7):null);
      if(!principal)throw issue(401,'Reconnect this device to your Studio account.');
      return principal;
    }
    const principal=authenticate();
    const guard=()=>{
      const active=authenticate();
      if(active.id!==principal.id||active.purpose!==principal.purpose)throw issue(403,'Device access changed.');
    };
    if(principal.purpose!=='publication'&&path==='/designer/status'&&method==='GET'&&designer){
      guard();
      const status=await designer.status(principal.owner);
      guard();
      reply(200,'application/json',JSON.stringify(status));
      return true;
    }
    if(principal.purpose!=='publication'&&path==='/designer/turn'&&method==='POST'&&designer){
      if(request.headers['content-type']!=='application/json')throw issue(415,'Send the Windows Designer message.');
      let input;
      try{input=JSON.parse(await readBody(request,uploadLimit));}
      catch(error){if(error.status)throw error;throw issue(400,'Invalid Windows Designer message.');}
      const payload=input?.request;
      if(typeof payload?.instructions!=='string'||!Array.isArray(payload.input)||!payload.input.length)
        throw issue(400,'Send a prepared Windows Designer message.');
      if(payload.tools?.length)throw issue(400,'Web research requires your own provider connection.');
      guard();
      const answer=await designer.turn(principal.owner,{instructions:payload.instructions,input:payload.input},guard);
      guard();
      reply(200,'application/json',JSON.stringify(answer));
      return true;
    }
    if(path==='/device'&&method==='DELETE'){
      devices.revoke(principal.owner,principal.id,principal.purpose);
      reply(200,'application/json','{}');
      return true;
    }
    if(path.startsWith('/publication/')&&publication&&principal.purpose==='publication'){
      const operation=path.slice('/publication/'.length);
      if(!(method==='GET'&&operation==='capabilities'||method==='POST'&&['components','assemblies'].includes(operation)))
        throw issue(405,'Use the Windows publishing controls.');
      const answer=await publication({request,url,operation,principal,guard});
      reply(answer.status,'application/json',Buffer.from(await answer.arrayBuffer()));
      return true;
    }
    if(principal.purpose==='publication')throw issue(403,'This Windows connection only publishes shared library entries.');
    if(principal.purpose==='designer')throw issue(403,'This Windows connection is for Studio AI.');
    if(path.startsWith('/libraries/')&&libraries){
      const answer=await libraries({path:path.slice('/libraries/'.length),method,principal,guard,request,url});
      guard();
      reply(answer.status,answer.headers.get('content-type')||'application/json',Buffer.from(await answer.arrayBuffer()));
      return true;
    }
    if(path==='/projects'&&method==='GET'){
      reply(200,'application/json',JSON.stringify({projects:await storage.list(principal.owner,guard)}));
      return true;
    }
    const id=path.startsWith('/projects/')?path.slice(10):null;
    if(id&&theirUuid.test(id)&&method==='GET'){
      const payload=await storage.read(principal.owner,id,guard);
      guard();reply(200,'application/octet-stream',payload);
      return true;
    }
    if(path==='/projects'&&method==='POST'||id&&theirUuid.test(id)&&method==='PUT'){
      if(request.headers['content-type']!=='application/octet-stream')throw issue(415,'Choose an editable Studio file.');
      const key=request.headers['idempotency-key'];
      if(method==='POST'&&!theirUuid.test(key||''))throw issue(400,'Retry from the Windows Studio dashboard.');
      const bytes=await readBody(request,uploadLimit);
      guard();
      const result=method==='POST'?await storage.create(principal.owner,key,bytes,guard):
        await storage.update(principal.owner,id,bytes,guard);
      reply(method==='POST'?201:200,'application/json',JSON.stringify(result));
      return true;
    }
    throw issue(404,'Cloud device operation unavailable.');
  };
}

