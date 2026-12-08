import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream,existsSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {isAbsolute,join,resolve,relative,sep} from 'node:path';
import {unlink,rmdir} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';
import {openAccounts,Problem} from './accounts.mjs';
import {publicRuntime,projectServices,permitted,browserAsset,checkSpace} from './runtime.mjs';
import {signIn,projects,failure,landing,guestProjects,guestBanner,storagePage,adminPage} from './pages.mjs';

const origin=new URL(process.env.STUDIO_ORIGIN||process.env.RENDER_EXTERNAL_URL||'http://127.0.0.1:3000');
const local=origin.protocol==='http:'&&['127.0.0.1','localhost'].includes(origin.hostname);
if((!local&&origin.protocol!=='https:')||origin.username||origin.password||origin.origin!==origin.href.replace(/\/$/,''))throw Error('Choose one HTTPS origin, or HTTP on loopback.');
const originsByHost=new Map([[origin.host,origin]]);
if(process.env.STUDIO_PUBLIC_ALIAS){
  const setting=process.env.STUDIO_PUBLIC_ALIAS,alias=new URL(setting);
  if(alias.protocol!=='https:'||alias.hostname.includes('*')||
      (setting!==alias.origin&&setting!==alias.origin+'/')||
      (alias.host===origin.host&&alias.origin!==origin.origin))throw Error('Choose one exact HTTPS origin for STUDIO_PUBLIC_ALIAS.');
  originsByHost.set(alias.host,alias);
}
const root=process.env.STUDIO_PUBLIC_RUNTIME,data=process.env.STUDIO_HOSTED_DATA;
if(!root||!data||!isAbsolute(root)||!isAbsolute(data))throw Error('Set absolute STUDIO_PUBLIC_RUNTIME and STUDIO_HOSTED_DATA directories.');
const inside=(a,b)=>{const r=relative(resolve(a),resolve(b));return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
if(inside(root,data)||inside(data,root))throw Error('Keep hosted data and public application files in separate directories.');
publicRuntime(root);mkdirSync(data,{recursive:true,mode:0o700});
const accounts=openAccounts(data),services=projectServices(root,data);
accounts.bootstrap(process.env.STUDIO_INITIAL_INVITE_HASHES);
if(process.argv.includes('--invite')){console.log(accounts.invite());accounts.close();process.exit(0);}
if(process.argv.includes('--invite-first-admin')){
  const login=process.argv[process.argv.indexOf('--invite-first-admin')+1];
  if(!login)throw Error('Supply the intended administrator email address.');
  console.log(accounts.inviteFirstAdmin(login));accounts.close();process.exit(0);
}
const {releaseInfo}=await import(pathToFileURL(join(root,'studio/release.mjs')));
const {guideAssets}=await import(pathToFileURL(join(root,'studio/guide/assets.mjs')));
const {referenceAsset}=await import(pathToFileURL(join(root,'studio/guide/reference-assets.mjs')));
const homePath=join(root,'studio','home.html');
const sharedHome=existsSync(homePath)&&Object.hasOwn(guideAssets,'/guide/studio-home.css')?readFileSync(homePath,'utf8'):null;
const componentPath=join(root,'budget','standalone-catalogue.mjs');
const standaloneCatalogue=existsSync(componentPath)?(await import(pathToFileURL(componentPath))).serveComponentCatalogue:null;
let publicAtlas;
async function atlasAsset(path){
  if(!path.startsWith('/assemblies/atlas/'))return null;
  if(!publicAtlas){
    const {atlasAssets}=await import(pathToFileURL(join(root,'studio/assembly-atlas/register.mjs')));
    publicAtlas=atlasAssets();
  }
  return Object.hasOwn(publicAtlas,path)?publicAtlas[path]:null;
}
function homePage(download,account,cloud,guest){
  if(!sharedHome)return landing(download);
  let html=sharedHome.replace('data-studio-delivery="windows"','data-studio-delivery="hosted"')
    .replace('https://studio.oneregeneration.life/login','/login');
  if(account||guest){
    let controls=account?'<a class="home-primary" href="/projects">Open Project Dashboard</a><a class="home-signin" href="/storage">Storage settings</a>':
      '<a class="home-primary" href="/guest-project">Return to guest project</a><a class="home-signin" href="/login">Sign in</a>';
    if(account&&guest)controls+='<a class="home-signin" href="/guest-project">Return to guest project</a>';
    if(account&&!cloud&&!guest)controls+='<form action="/guest" method="post"><button class="home-primary">Open a temporary project</button></form>';
    html=html.replace(/<div class="home-actions">[\s\S]*?<\/div>/,'<div class="home-actions">'+controls+'</div>')
      .replace(/<p class="home-account" data-hosted>[\s\S]*?<\/p>/,'');
  }
  if(!download)html=html.replace(/<a data-hosted href="\/download\/windows">[\s\S]*?<\/a>/,'');
  return html;
}
const {fingerprint,inspectTransfer,makeTransfer,stageProject}=await import(pathToFileURL(join(root,'studio/project-transfer.mjs')));
const savedService=join(root,'studio','assembly-atlas','saved-service.mjs');
let assemblyDb,assemblyLibrary,assemblyLimit,assemblyUpload=false;
if(existsSync(savedService)){
  const {openAssemblyLibrary,assemblyBodyLimit}=await import(pathToFileURL(savedService));
  assemblyLimit=assemblyBodyLimit;
  if(!Number.isSafeInteger(assemblyLimit)||assemblyLimit<=0||assemblyLimit>36*1024*1024)throw Error('Invalid Assembly Library request limit.');
  assemblyDb=new DatabaseSync(join(data,'assemblies.sqlite'));
  assemblyDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  assemblyLibrary=openAssemblyLibrary(assemblyDb);
}
const commit=process.env.RENDER_GIT_COMMIT;
const health=JSON.stringify({status:'ok',gateway:'2026-12-08.storage.2',studioRelease:releaseInfo.studioRelease,
  ...(/^[a-f0-9]{7,64}$/i.test(commit||'')?{gitCommit:commit}:{})});
let trafficGate;
if(process.env.STUDIO_TRAFFIC_MODULE){
  if(!isAbsolute(process.env.STUDIO_TRAFFIC_MODULE))throw Error('Set an absolute traffic module path.');
  const {installTrafficBudget}=await import(pathToFileURL(process.env.STUDIO_TRAFFIC_MODULE));
  trafficGate=await installTrafficBudget({data,origin:origin.origin});
  if(typeof trafficGate!=='function')throw Error('The traffic installer must return a request handler.');
}
const zip=process.env.STUDIO_WINDOWS_ZIP;
const releaseLink=process.env.STUDIO_DOWNLOAD_URL ? new URL(process.env.STUDIO_DOWNLOAD_URL) : null;
if(releaseLink&&(releaseLink.protocol!=='https:'||releaseLink.hostname!=='github.com'||releaseLink.port||releaseLink.username||releaseLink.password||releaseLink.search||releaseLink.hash||!/^\/[\w.-]+\/[\w.-]+\/releases\/download\/[\w.-]+\/[\w.-]+\.zip$/i.test(releaseLink.pathname)))throw Error('Choose the HTTPS URL of the pinned GitHub Release ZIP.');
if(zip&&(!isAbsolute(zip)||!zip.toLowerCase().endsWith('.zip')||!statSync(zip).isFile()))throw Error('STUDIO_WINDOWS_ZIP must be an absolute path to the approved ZIP.');
const publicFiles=new Map(['home.css','workspace.css','workspace.js'].map(name=>['/hosted/'+name,{type:name.endsWith('css')?'text/css':'text/javascript',bytes:readFileSync(new URL(name,import.meta.url))}]));
for(const name of ['studio-shell.js','studio-shell.css']){
  const path=join(root,'studio','guide',name);
  if(existsSync(path))publicFiles.set('/guide/'+name,{type:name.endsWith('.css')?'text/css':'text/javascript',bytes:readFileSync(path)});
}
const cap=12*1024*1024;
async function readBody(req,max){
  if(Number(req.headers['content-length'])>max)throw new Problem(413,'This request is too large.');
  const chunks=[];let n=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){n+=chunk.length;if(n>max)throw new Problem(413,'This request is too large.');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
const publicPolicy="default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
let sweeping=false;
async function sweep(){
  if(sweeping)return;
  sweeping=true;
  try{
    for(const {id} of accounts.expireGuests()){
      if(!/^[a-f0-9-]{36}$/.test(id)||!await services.release(id))continue;
      const folder=join(data,'projects',id);
      try{
        for(const file of ['project.sqlite','project.sqlite-wal','project.sqlite-shm','project.sqlite-journal']){
          await unlink(join(folder,file)).catch(e=>{if(e.code!=='ENOENT')throw e;});
        }
        await rmdir(folder).catch(e=>{if(e.code!=='ENOENT')throw e;});
        accounts.removedFolder(id);
      }catch(error){console.error('Guest folder cleanup deferred:',error.code);}
    }
  }finally{sweeping=false;}
}
await sweep();
const sweepTimer=setInterval(()=>sweep().catch(()=>console.error('Guest expiry check deferred')),60000);
sweepTimer.unref();
const writing=new Set();
const server=createServer(async(req,res)=>{
  let writer,releaseAssemblyUpload=false;
  const reply=(status,type,body,headers={})=>{res.writeHead(status,{'Content-Type':type,...headers});res.end(req.method==='HEAD'?undefined:body);};
  const hostedPage=(status,body)=>reply(status,'text/html; charset=utf-8',publicFiles.has('/guide/studio-shell.js')&&publicFiles.has('/guide/studio-shell.css')?
    body.replace('</head>','<link rel="stylesheet" href="/guide/studio-shell.css"><script type="module" src="/guide/studio-shell.js"></script></head>'):body);
  const redirect=(url,headers={})=>reply(303,'text/plain','',{Location:url,...headers});
  for(const [k,v] of Object.entries({'Cache-Control':'private, no-store','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':publicPolicy}))res.setHeader(k,v);
  try{
    const authority=originsByHost.get(req.headers.host?.toLowerCase());
    if(!authority)throw new Problem(421,'Use a configured Studio address.');
    const u=new URL(req.url,authority),method=req.method,reading=method==='GET'||method==='HEAD';
    if(u.origin!==authority.origin)throw new Problem(421,'Use a configured Studio address.');
    if(u.pathname==='/healthz'&&reading)return reply(200,'application/json',health);
    if(!reading&&req.headers.origin!==authority.origin)throw new Problem(403,'Use this Studio to make changes.');
    const secure=authority.protocol==='https:',cookies=secure?'__Host-studio':'studio_local',guestCookie=cookies+'-guest';
    const cookie=(value,age,name=cookies)=>name+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+age+(secure?'; Secure':'');
    if(trafficGate&&await trafficGate(req,res))return;
    if(u.pathname==='/download/windows'&&reading){
      if(releaseLink)return redirect(releaseLink.href);
      if(!zip)throw new Problem(404,'The Windows download is unavailable.');
      res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="Design-and-Build-Studio-Windows-x64.zip"','Content-Length':statSync(zip).size});
      if(method==='HEAD')return res.end();await pipeline(createReadStream(zip),res);return;
    }
    const asset=publicFiles.get(u.pathname);
    if(asset&&reading)return reply(200,asset.type,asset.bytes);
    if(reading&&Object.hasOwn(guideAssets,u.pathname)){
      const [path,type]=guideAssets[u.pathname];
      return reply(200,type,method==='HEAD'?'':readFileSync(path));
    }
    if(reading&&(/^(?:\/guide\/references\/|\/assemblies\/atlas\/evidence\/)/.test(u.pathname))){
      const ref=referenceAsset(u.pathname);
      if(ref){for(const [name,value] of Object.entries(ref.headers))res.setHeader(name,value);
        return reply(200,ref.headers['Content-Type'],method==='HEAD'?'':ref.body());}
    }
    if(reading&&u.pathname.startsWith('/assemblies/atlas/')){
      const entry=await atlasAsset(u.pathname);
      if(entry)return reply(200,entry.mime,method==='HEAD'?'':entry.body);
    }
    const tokens=(req.headers.cookie||'').split(';').map(c=>c.trim());
    const readCookie=name=>tokens.find(c=>c.startsWith(name+'='))?.slice(name.length+1);
    const session=readCookie(cookies),account=accounts.user(session);
    const guestSession=readCookie(guestCookie),guest=accounts.user(guestSession);
    const info=guest&&accounts.guestInfo(guest);
    const download=Boolean(zip||releaseLink), roles=accounts.access(account);
    const form=async()=>{if(!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))throw new Problem(415,'Use the account or project form.');return Object.fromEntries(new URLSearchParams((await readBody(req,8192)).toString()));};
    if(u.pathname==='/'&&reading&&!account&&!info)return sharedHome?reply(200,'text/html; charset=utf-8',homePage(download,false,false,false)):hostedPage(200,landing(download));
    if(u.pathname==='/home'&&reading)return sharedHome?reply(200,'text/html; charset=utf-8',homePage(download,account,roles.cloud,Boolean(info))):hostedPage(200,landing(download));
    if(u.pathname==='/guest'&&method==='POST'){
      if(account&&roles.cloud)return redirect('/projects');
      if(info)return redirect('/p/'+accounts.list(guest)[0].id+'/design/?mode=edit');
      const {model}=await form();
      checkSpace(data,'new',true);
      const opened=accounts.beginGuest(req.socket.remoteAddress||'',model||'shed');
      return redirect('/p/'+opened.id+'/design/?mode=edit',{'Set-Cookie':cookie(opened.session,604800,guestCookie)});
    }
    if(['/login','/register'].includes(u.pathname)){
      const register=u.pathname==='/register';
      const separate=!register&&u.searchParams.get('separate')==='1';
      if(reading)return hostedPage(200,signIn(register,'',Boolean(info),separate));
      if(method!=='POST')throw new Problem(405,'Use the sign-in form.');
      try{
        const claiming=info&&!separate;
        const value=await accounts.authenticate(await form(),register,req.socket.remoteAddress||'',claiming?guestSession:null);
        if(session)accounts.logout(session);
        const headers=[cookie(value,604800)];
        if(claiming)headers.push(cookie('',0,guestCookie));
        return redirect('/projects',{'Set-Cookie':headers});
      }catch(e){if(!e.status)throw e;return reply(e.status,'text/html; charset=utf-8',signIn(register,e.message,Boolean(info),separate));}
    }
    if(standaloneCatalogue&&(u.pathname==='/components'||u.pathname.startsWith('/components/'))){
      const owner=roles.cloud?account:null;
      const directory=owner?join(data,'account-libraries',owner):null;
      let body;
      const headers={};
      if(!reading){
        if(!owner)throw new Problem(403,'Cloud storage is required to save a private catalogue.');
        if(method!=='POST'||u.pathname!=='/components/catalogue.json')throw new Problem(405,'Use the catalogue edit form.');
        if(writing.size>=4||writing.has(owner))throw new Problem(429,'Another save is in progress. Try again shortly.');
        writer=owner;writing.add(writer);
        body=await readBody(req,16000);
        checkSpace(data,'new',false,body.length);
        if(accounts.user(session)!==owner||!accounts.access(owner).cloud)throw new Problem(403,'Catalogue access changed.');
        headers.origin=authority.origin;
        headers['content-type']=req.headers['content-type']||'';
      }
      const answer=await standaloneCatalogue(new Request(u,{method,headers,body}),{directory,editable:Boolean(owner)});
      const type=answer.headers.get('content-type')||'application/octet-stream';
      if(answer.headers.has('content-security-policy'))res.setHeader('Content-Security-Policy',answer.headers.get('content-security-policy'));
      if(answer.headers.has('location'))res.setHeader('Location',answer.headers.get('location'));
      if(!answer.body)return reply(answer.status,type,'');
      res.writeHead(answer.status,{'Content-Type':type});
      await pipeline(Readable.fromWeb(answer.body),res);
      return;
    }
    if(u.pathname==='/api/account'&&reading)
      return reply(200,'application/json',JSON.stringify({signedIn:Boolean(account),cloud:roles.cloud,admin:roles.admin}));
    if(u.pathname==='/storage'&&reading)
      return account?reply(200,'text/html; charset=utf-8',storagePage(roles,Boolean(info))):redirect('/login');
    if(u.pathname==='/storage/admin-activation'&&method==='POST'){
      if(!account)throw new Problem(401,'Sign in to activate your invitation.');
      const {invite}=await form();
      accounts.redeemFirstAdmin(accounts.user(session),String(invite||'').trim());
      return redirect('/admin/accounts');
    }
    if(u.pathname==='/storage/redeem'&&method==='POST'){
      if(!account)throw new Problem(401,'Sign in to redeem an invitation.');
      const {invite}=await form();accounts.redeem(accounts.user(session),String(invite||'').trim());
      return redirect('/storage');
    }
    if(u.pathname==='/storage/claim'&&method==='POST'){
      await form();accounts.claim(session,guestSession);
      return redirect('/projects',{'Set-Cookie':cookie('',0,guestCookie)});
    }
    if(u.pathname==='/admin/accounts'){
      if(!roles.admin)throw new Problem(403,'Administrator access required.');
      if(reading)return reply(200,'text/html; charset=utf-8',adminPage(accounts.adminAccounts(account)));
      if(method==='POST'){
        const {action,target,email,cloud,confirmation}=await form(),actor=accounts.user(session);
        if(action==='invite')return reply(200,'text/html; charset=utf-8',adminPage(accounts.adminAccounts(actor),accounts.adminInvite(actor)));
        if(action==='add')return hostedPage(200,adminPage(accounts.adminAccounts(actor),accounts.addAccount(actor,email,cloud==='yes')));
        accounts.changeAccess(actor,target,action);
        return redirect('/admin/accounts');
      }
    }
    if(u.pathname==='/logout'&&method==='POST'){accounts.logout(session);return redirect('/login',{'Set-Cookie':cookie('',0),'Clear-Site-Data':'"cache", "storage"'});}
    if(info&&(u.pathname==='/guest-project'||(!account&&['/','/projects'].includes(u.pathname)))&&reading)return hostedPage(200,guestProjects(accounts.list(guest)[0],info.until));
    if(!account&&!info){
      if(reading&&['/','/projects'].includes(u.pathname))return redirect('/login');
      throw new Problem(401,guestSession?'Your guest session has ended. Open Studio to start again, or sign in to reopen a project you kept.':'Use the original guest browser or sign in to open this project.');
    }
    if(reading&&['/','/projects'].includes(u.pathname)){
      let html=projects(roles.cloud?accounts.list(account):[],download,roles);
      if(info)html=html.replace('</main>','<p><a href="/guest-project">Return to separate guest project</a></p></main>');
      return hostedPage(200,html);
    }
    const assemblyRoute=u.pathname==='/api/assembly-library'||/^\/p\/[a-f0-9-]{36}\/api\/assembly-library$/.test(u.pathname);
    if(assemblyRoute&&assemblyLibrary){
      const scope=u.pathname.split('/')[2];
      const owner=u.pathname.startsWith('/p/')?
        (account&&accounts.owned(account,scope)?.owner)||(info&&accounts.owned(guest,scope)?.owner):
        (roles.cloud&&account)||(info&&guest);
      if(!owner)throw new Problem(404,'Library or project unavailable.');
      let body;
      if(method==='POST'){
        if(assemblyUpload||writing.size>=4||writing.has(owner))
          throw new Problem(429,'Another library save is in progress. Try again shortly.');
        assemblyUpload=releaseAssemblyUpload=true;
        writer=owner;writing.add(writer);
        body=await readBody(req,owner===guest?Math.min(assemblyLimit,4*1024*1024):assemblyLimit);
        checkSpace(data,'new',false,body.length);
        if(accounts.user(owner===guest?guestSession:session)!==owner||owner!==guest&&!accounts.access(owner).cloud)
          throw new Problem(403,'Library access changed.');
      }
      if(method!=='GET'&&method!=='POST')throw new Problem(405,'Use GET or POST.');
      const headers={'content-type':req.headers['content-type']||''};
      if(method==='POST')headers.origin=authority.origin;
      const answer=await assemblyLibrary(new Request(u,{method,headers,body}),owner);
      const type=answer.headers.get('content-type')||'application/octet-stream';
      res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");
      if(!/^application\/json(?:;|$)/i.test(type)){
        res.setHeader('Content-Disposition',answer.headers.get('content-disposition')||'attachment');
      }
      if(!answer.body)return reply(answer.status,type,'');
      res.writeHead(answer.status,{'Content-Type':type});
      await pipeline(Readable.fromWeb(answer.body),res);
      return;
    }
    if(u.pathname==='/api/storage/import'&&method==='POST'){
      if(!roles.cloud)throw new Problem(403,'Cloud storage is required.');
      if(req.headers['content-type']!=='application/octet-stream')throw new Problem(415,'Choose an editable Studio project file.');
      if(writing.size>=4||writing.has(account))throw new Problem(429,'Another save is in progress. Try again shortly.');
      writer=account;writing.add(writer);
      const bytes=await readBody(req,cap);
      let archive;
      try{archive=inspectTransfer(bytes);}catch(e){throw new Problem(400,e.message);}
      if(archive.kind!=='project'||archive.projects.length!==1||archive.library||archive.savedFolder||archive.projects[0].savedFolder)
        throw new Problem(400,'Choose a single editable project without its offline library.');
      const {file,name}=archive.projects[0],id=randomUUID(),folder=join(data,'projects',id);
      checkSpace(data,id,false,bytes.length);
      mkdirSync(join(data,'projects'),{recursive:true,mode:0o700});
      mkdirSync(folder,{mode:0o700});
      try{
        await stageProject(join(folder,'project.sqlite'),file);
        checkSpace(data,id,false);
        if(accounts.user(session)!==account)throw new Problem(409,'Sign in again before importing.');
        accounts.create(account,name.slice(0,100),file.project.model,id,file.project.id);
      }catch(e){
        for(const suffix of ['','-wal','-shm','-journal'])
          await unlink(join(folder,'project.sqlite'+suffix)).catch(error=>{if(error.code!=='ENOENT')throw error;});
        await rmdir(folder);
        if(e.status)throw e;
        throw new Problem(400,'Studio could not restore the contents of this file.');
      }
      return reply(201,'application/json',JSON.stringify({url:'/p/'+id+'/design/?mode=edit'}));
    }
    if(u.pathname==='/projects'&&method==='POST'){const {name,model}=await form();checkSpace(data,'new',false);const id=accounts.create(account||guest,name,model);return redirect('/p/'+id+'/design/?mode=edit');}
    const scoped=/^\/p\/([a-f0-9-]{36})(\/.*)$/.exec(u.pathname);
    const project=scoped&&((account&&accounts.owned(account,scoped[1]))||(info&&accounts.owned(guest,scoped[1])));if(!project)throw new Problem(404,'Project or page unavailable.');
    project.guest=Boolean(info&&project.owner===guest);
    const path=scoped[2];
    if(path==='/projects'&&reading)return redirect('/projects');
    if(path==='/api/storage/update'&&method==='POST'){
      if(project.guest||!roles.cloud)throw new Problem(403,'Cloud storage is required.');
      if(req.headers['content-type']!=='application/octet-stream')throw new Problem(415,'Choose an editable Studio project file.');
      if(writing.size>=4||writing.has(project.owner))throw new Problem(429,'Another save is in progress. Try again shortly.');
      writer=project.owner;writing.add(writer);
      const bytes=await readBody(req,cap);
      let archive;
      try{archive=inspectTransfer(bytes);}catch(e){throw new Problem(400,e.message);}
      const entry=archive.projects[0];
      if(archive.kind!=='project'||archive.projects.length!==1||archive.library||archive.savedFolder||entry.savedFolder||
        entry.key!==project.id||!/^[a-f0-9]{64}$/.test(entry.base||''))
        throw new Problem(409,'Choose an editable file that was opened from this cloud project. You can also import it as a new copy.');
      checkSpace(data,project.id,false,bytes.length);
      await services.use(project,async upstream=>{
        if(accounts.user(session)!==project.owner||!accounts.owned(project.owner,project.id))
          throw new Problem(403,'Project access changed.');
        const checkpoint=upstream+'/api/project-checkpoint';
        const answer=await fetch(checkpoint,{redirect:'error',signal:AbortSignal.timeout(20000)});
        if(!answer.ok)throw new Problem(502,'Studio could not read the current project.');
        const current=await answer.json();
        if(entry.base!==fingerprint(current))throw new Problem(409,'The cloud project has changed. The local file and cloud project are intact. Import a separate copy to compare.');
        if(accounts.user(session)!==project.owner||!accounts.owned(project.owner,project.id))
          throw new Problem(403,'Project access changed.');
        const result=await fetch(checkpoint,{method:'PUT',headers:{'content-type':'application/json'},
          body:JSON.stringify({file:entry.file,expected:{design:current.design.revision,budget:current.budget.revision,
            foundation:current.foundationRevision??0,dialogue:current.dialogue?.revision??0}}),
          redirect:'error',signal:AbortSignal.timeout(25000)});
        if(!result.ok){const error=await result.json().catch(()=>null);throw new Problem(result.status,error?.error||'Studio could not restore this file.');}
        return reply(200,'application/json',JSON.stringify({url:'/p/'+project.id+'/design/?mode=edit'}));
      });
      return;
    }
    if(path==='/api/storage/export'&&reading){
      const bytes=await services.use(project,async upstream=>{
        const answer=await fetch(upstream+'/api/project-checkpoint',{redirect:'error',signal:AbortSignal.timeout(20000)});
        if(!answer.ok)throw new Problem(502,'Studio could not read the current project.');
        if(!accounts.owned(project.owner,project.id)||accounts.user(project.guest?guestSession:session)!==project.owner)
          throw new Problem(409,'Project access changed. Reopen Your Projects.');
        const file=await answer.json();
        return makeTransfer([{key:project.id,name:project.name,file}]);
      });
      return reply(200,'application/octet-stream',bytes,{'Content-Disposition':'attachment; filename="Studio-project.studio"'});
    }
    if(path==='/api/copy-sources'&&reading)return reply(200,'application/json','[]');
    if(path==='/api/dialogue/reader'&&reading)return reply(200,'application/json','{"fast":false,"handwriting":false,"visual":false,"precedent":false}');
    if(!permitted(path,method))throw new Problem(404,'This operation is unavailable in the hosted edition.');
    let body;
    if(!reading){
      if(!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Expected JSON.');
      if(writing.size>=4||writing.has(project.owner))throw new Problem(429,'Another save is in progress. Try again shortly.');
      writer=project.owner;writing.add(writer);
      body=await readBody(req,project.guest?4*1024*1024:cap);
      checkSpace(data,project.id,project.guest,body.length);
      if(path==='/api/dialogue/turn'){
        let turn;try{turn=JSON.parse(body);}catch{throw new Problem(400,'Invalid project message.');}
        if(!turn||typeof turn!=='object'||Array.isArray(turn)||(turn.reader&&turn.reader!=='offline')||turn.research)throw new Problem(400,'Only the built-in project reader is available.');
        turn.reader='offline';turn.research=false;body=Buffer.from(JSON.stringify(turn));
      }
    }
    const stillOwned=()=>accounts.user(project.guest?guestSession:session)===project.owner&&accounts.owned(project.owner,project.id);
    if(!stillOwned())throw new Problem(409,'Project access changed. Reopen Your Projects.');
    await services.use(project,async upstream=>{
      if(!stillOwned())throw new Problem(409,'Project access changed. Reopen Your Projects.');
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
        const scope=accounts.draftScope(project.guest?guestSession:session);
        let bytes=browserAsset(path,type,Buffer.from(await answer.arrayBuffer()),project.id,scope);
        if(project.guest&&['/','/index.html','/design/','/design/index.html'].includes(path)){
          bytes=bytes.toString().replace(/<body\b[^>]*>/i,tag=>tag+guestBanner(info.until));
        }
        return reply(answer.status,type,bytes);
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
  }finally{if(writer)writing.delete(writer);if(releaseAssemblyUpload)assemblyUpload=false;}
});
server.requestTimeout=60000;server.headersTimeout=15000;
server.listen(Number(process.env.PORT||origin.port||3000),local?'127.0.0.1':'0.0.0.0',()=>console.log('Hosted Studio ready'));
let stopping=false;
function close(){
  if(stopping)return;
  stopping=true;
  clearInterval(sweepTimer);
  const deadline=setTimeout(()=>server.closeAllConnections(),10000);
  deadline.unref();
  server.close(()=>{clearTimeout(deadline);services.close();accounts.close();assemblyDb?.close();process.exit(0);});
  server.closeIdleConnections();
}
process.once('SIGTERM',close);process.once('SIGINT',close);process.on('message',m=>{if(m==='shutdown')close();});
