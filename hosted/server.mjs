import {createServer} from 'node:http';
import {createReadStream,mkdirSync,readFileSync,statSync} from 'node:fs';
import {isAbsolute,join,resolve,relative,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {openAccounts,Problem} from './accounts.mjs';
import {publicRuntime,projectServices,permitted,browserAsset,diskSize} from './runtime.mjs';
import {signIn,projects,failure} from './pages.mjs';

const origin=new URL(process.env.STUDIO_ORIGIN||process.env.RENDER_EXTERNAL_URL||'http://127.0.0.1:3000');
const local=origin.protocol==='http:'&&['127.0.0.1','localhost'].includes(origin.hostname);
if((!local&&origin.protocol!=='https:')||origin.username||origin.password||origin.origin!==origin.href.replace(/\/$/,''))throw Error('Choose one HTTPS origin, or HTTP on loopback.');
const root=process.env.STUDIO_PUBLIC_RUNTIME,data=process.env.STUDIO_HOSTED_DATA;
if(!root||!data||!isAbsolute(root)||!isAbsolute(data))throw Error('Set absolute STUDIO_PUBLIC_RUNTIME and STUDIO_HOSTED_DATA directories.');
const inside=(a,b)=>{const r=relative(resolve(a),resolve(b));return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
if(inside(root,data)||inside(data,root))throw Error('Keep hosted data and public application files in separate directories.');
publicRuntime(root);mkdirSync(data,{recursive:true,mode:0o700});
const accounts=openAccounts(data),services=projectServices(root,data);
accounts.bootstrap(process.env.STUDIO_INITIAL_INVITE_HASHES);
if(process.argv.includes('--invite')){console.log(accounts.invite());accounts.close();process.exit(0);}
const zip=process.env.STUDIO_WINDOWS_ZIP;
const releaseLink=process.env.STUDIO_DOWNLOAD_URL ? new URL(process.env.STUDIO_DOWNLOAD_URL) : null;
if(releaseLink&&(releaseLink.protocol!=='https:'||releaseLink.hostname!=='github.com'||releaseLink.port||releaseLink.username||releaseLink.password||releaseLink.search||releaseLink.hash||!/^\/[\w.-]+\/[\w.-]+\/releases\/download\/[\w.-]+\/[\w.-]+\.zip$/i.test(releaseLink.pathname)))throw Error('Choose the HTTPS URL of the pinned GitHub Release ZIP.');
if(zip&&(!isAbsolute(zip)||!zip.toLowerCase().endsWith('.zip')||!statSync(zip).isFile()))throw Error('STUDIO_WINDOWS_ZIP must be an absolute path to the approved ZIP.');
const cookies=local?'studio_local':'__Host-studio';
const cookie=(value,age)=>cookies+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+age+(local?'':'; Secure');
const publicFiles=new Map(['home.css','workspace.css','workspace.js'].map(name=>['/hosted/'+name,{type:name.endsWith('css')?'text/css':'text/javascript',bytes:readFileSync(new URL(name,import.meta.url))}]));
const cap=12*1024*1024;
async function readBody(req,max){
  if(Number(req.headers['content-length'])>max)throw new Problem(413,'This request is too large.');
  const chunks=[];let n=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){n+=chunk.length;if(n>max)throw new Problem(413,'This request is too large.');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
const publicPolicy="default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const server=createServer(async(req,res)=>{
  const reply=(status,type,body,headers={})=>{res.writeHead(status,{'Content-Type':type,...headers});res.end(req.method==='HEAD'?undefined:body);};
  const redirect=(url,headers={})=>reply(303,'text/plain','',{Location:url,...headers});
  for(const [k,v] of Object.entries({'Cache-Control':'private, no-store','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':publicPolicy}))res.setHeader(k,v);
  try{
    const u=new URL(req.url,origin),method=req.method,reading=method==='GET'||method==='HEAD';
    if(u.pathname==='/healthz'&&reading)return reply(200,'application/json','{"status":"ok","gateway":"2026-12-06.hosted.1"}');
    if(req.headers.host!==origin.host||u.origin!==origin.origin)throw new Problem(421,'Use the configured Studio address.');
    if(!reading&&req.headers.origin!==origin.origin)throw new Problem(403,'Use this Studio to make changes.');
    if(u.pathname==='/download/windows'&&reading){
      if(releaseLink)return redirect(releaseLink.href);
      if(!zip)throw new Problem(404,'The Windows download is unavailable.');
      res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="Design-and-Build-Studio-Windows-x64.zip"','Content-Length':statSync(zip).size});
      if(method==='HEAD')return res.end();await pipeline(createReadStream(zip),res);return;
    }
    const asset=publicFiles.get(u.pathname);
    if(asset&&reading)return reply(200,asset.type,asset.bytes);
    const match=(req.headers.cookie||'').split(';').map(c=>c.trim()).find(c=>c.startsWith(cookies+'='));
    const session=match?.slice(cookies.length+1),user=accounts.user(session);
    const form=async()=>{if(!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))throw new Problem(415,'Use the account or project form.');return Object.fromEntries(new URLSearchParams((await readBody(req,8192)).toString()));};
    if(['/login','/register'].includes(u.pathname)){
      const register=u.pathname==='/register';
      if(reading)return reply(200,'text/html; charset=utf-8',signIn(register));
      if(method!=='POST')throw new Problem(405,'Use the sign-in form.');
      try{
        const value=await accounts.authenticate(await form(),register,req.socket.remoteAddress||'');
        if(session)accounts.logout(session);
        return redirect('/projects',{'Set-Cookie':cookie(value,604800)});
      }catch(e){if(!e.status)throw e;return reply(e.status,'text/html; charset=utf-8',signIn(register,e.message));}
    }
    if(u.pathname==='/logout'&&method==='POST'){accounts.logout(session);return redirect('/login',{'Set-Cookie':cookie('',0),'Clear-Site-Data':'"cache", "storage"'});}
    if(!user){
      if(reading&&['/','/projects'].includes(u.pathname))return redirect('/login');
      throw new Problem(401,'Sign in to open this project.');
    }
    if(reading&&['/','/projects'].includes(u.pathname))return reply(200,'text/html; charset=utf-8',projects(accounts.list(user),Boolean(zip||releaseLink)));
    if(u.pathname==='/projects'&&method==='POST'){const {name,model}=await form();const id=accounts.create(user,name,model);return redirect('/p/'+id+'/design/?mode=edit');}
    const scoped=/^\/p\/([a-f0-9-]{36})(\/.*)$/.exec(u.pathname);
    const project=scoped&&accounts.owned(user,scoped[1]);if(!project)throw new Problem(404,'Project or page unavailable.');
    const path=scoped[2];
    if(path==='/projects'&&reading)return redirect('/projects');
    if(path==='/api/copy-sources'&&reading)return reply(200,'application/json','[]');
    if(path==='/api/dialogue/reader'&&reading)return reply(200,'application/json','{"fast":false,"handwriting":false,"visual":false,"precedent":false}');
    if(!permitted(path,method))throw new Problem(404,'This operation is unavailable in the hosted edition.');
    let body;
    if(!reading){
      if(!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Expected JSON.');
      if(diskSize(join(data,'projects',project.id,'project.sqlite'))+diskSize(join(data,'projects',project.id,'project.sqlite-wal'))>192*1024*1024)throw new Problem(507,'This project has reached its beta storage allowance.');
      body=await readBody(req,cap);
      if(path==='/api/dialogue/turn'){
        let turn;try{turn=JSON.parse(body);}catch{throw new Problem(400,'Invalid project message.');}
        if(!turn||typeof turn!=='object'||Array.isArray(turn)||(turn.reader&&turn.reader!=='offline')||turn.research)throw new Problem(400,'Only the built-in project reader is available.');
        turn.reader='offline';turn.research=false;body=Buffer.from(JSON.stringify(turn));
      }
    }
    await services.use(project,async upstream=>{
      const headers={};
      for(const name of ['content-type','x-studio-design-revision','x-studio-foundation-version','x-studio-foundation-revision'])if(req.headers[name])headers[name]=req.headers[name];
      const answer=await fetch(upstream+path+u.search,{method,headers,body,redirect:'manual',signal:AbortSignal.timeout(45000)});
      if(answer.status>=300&&answer.status<400){
        const dest=new URL(answer.headers.get('location'),upstream);
        if(dest.origin!==upstream)throw new Problem(404,'This destination is unavailable.');
        return redirect('/p/'+project.id+dest.pathname+dest.search+dest.hash);
      }
      let type=answer.headers.get('content-type')||'application/octet-stream';
      const isApi=path.startsWith('/api/');
      const policy=answer.headers.get('content-security-policy')||"default-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";
      res.setHeader('Content-Security-Policy',isApi?"default-src 'none'; sandbox":policy+"; frame-ancestors 'self'");
      if(path==='/api/dialogue/source'&&!/^image\/(png|jpeg|webp)(;|$)/i.test(type)){
        type='application/octet-stream';res.setHeader('Content-Disposition','attachment');
      }
      if(method==='HEAD'||!answer.body)return reply(answer.status,type,'');
      if(!isApi&&/(javascript|text\/html|text\/css)/i.test(type)){
        const scope=createHash('sha256').update(session).digest('hex').slice(0,24);
        return reply(answer.status,type,browserAsset(path,type,Buffer.from(await answer.arrayBuffer()),project.id,scope));
      }
      const stream=Readable.fromWeb(answer.body);
      stream.on('error',()=>{if(!res.destroyed)res.destroy();});
      res.writeHead(answer.status,{'Content-Type':type});await pipeline(stream,res);
    });
  }catch(e){
    if(res.headersSent){res.destroy();return;}
    const status=e.status||500,message=e.status?e.message:'Studio could not complete this request.';
    if(!e.status)console.error('Hosted request failed:',e.name);
    if(req.url.includes('/api/'))reply(status,'application/json',JSON.stringify({error:message}));
    else reply(status,'text/html; charset=utf-8',failure(message));
  }
});
server.requestTimeout=60000;server.headersTimeout=15000;
server.listen(Number(process.env.PORT||origin.port||3000),local?'127.0.0.1':'0.0.0.0',()=>console.log('Hosted Studio ready'));
let stopping=false;
function close(){
  if(stopping)return;
  stopping=true;
  const deadline=setTimeout(()=>server.closeAllConnections(),10000);
  deadline.unref();
  server.close(()=>{clearTimeout(deadline);services.close();accounts.close();process.exit(0);});
  server.closeIdleConnections();
}
process.once('SIGTERM',close);process.once('SIGINT',close);process.on('message',m=>{if(m==='shutdown')close();});
