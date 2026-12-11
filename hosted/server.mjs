import {browserLocalDashboard,browserLocalEditor} from './browser-local-page.mjs';
import {createServer} from 'node:http';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream,existsSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {isAbsolute,join,resolve,relative,sep} from 'node:path';
import {unlink,rmdir} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {pathToFileURL} from 'node:url';
import {openAccounts,Problem} from './accounts.mjs';
import {publicRuntime,projectServices,permitted,browserAsset,checkSpace} from './runtime.mjs';
import {esc,signIn,projects,failure,landing,guestProjects,projectFiles,guestStart,signedOutProjects,storagePage,adminPage,adminLibrariesPage,modelSettingsPage,operatorModelsPage} from './pages.mjs';
import {deviceRoutes} from './device-routes.mjs';
import {firstAdminPath,firstAdminSetup} from './first-admin.mjs';
import {projectStorage} from './project-storage.mjs';
import {hostedProviders} from './provider-bridge.mjs';
import {openBrowserProject,requireReopenable} from './browser-projects.mjs';
import {openPublishedLibrary} from './published-library.mjs';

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
const accounts=openAccounts(data);
const adminSetup=firstAdminSetup(process.env.STUDIO_FIRST_ADMIN_SETUP,{accounts,local,
  origin:local?origin.origin:'https://studio.oneregeneration.life'});
let providers;
const services=projectServices(root,data,project=>providers?.register(project));
accounts.bootstrap(process.env.STUDIO_INITIAL_INVITE_HASHES);
if(process.argv.includes('--invite')){console.log(accounts.invite());accounts.close();process.exit(0);}
if(process.argv.includes('--invite-first-admin')){
  const login=process.argv[process.argv.indexOf('--invite-first-admin')+1];
  if(!login)throw Error('Supply the intended administrator email address.');
  console.log(accounts.inviteFirstAdmin(login));accounts.close();process.exit(0);
}
const {releaseInfo}=await import(pathToFileURL(join(root,'studio/release.mjs')));
const readerFolder=join(root,'studio','drawing-reader');
const portableReader=existsSync(join(readerFolder,'portable','manifest.json'))?
  (await import(pathToFileURL(join(readerFolder,'portable-assets.mjs')))).servePortableReader:null;
const {guideAssets}=await import(pathToFileURL(join(root,'studio/guide/assets.mjs')));
const {referenceAsset}=await import(pathToFileURL(join(root,'studio/guide/reference-assets.mjs')));
const workbenchModule=join(root,'studio/guide/workbench-response.mjs');
const workbenchResponseBody=existsSync(workbenchModule)?
  (await import(pathToFileURL(workbenchModule))).workbenchResponseBody:(_path,asset)=>asset.body;
const homePath=join(root,'studio','home.html');
const sharedHome=existsSync(homePath)&&Object.hasOwn(guideAssets,'/guide/studio-home.css')?readFileSync(homePath,'utf8'):null;
const startPath=join(root,'studio','start-project.html');
const startPage=existsSync(startPath)?readFileSync(startPath,'utf8').replace('data-studio-delivery="windows"','data-studio-delivery="hosted"'):null;
const {intakeBytes,mergeSources}=await import(pathToFileURL(join(root,'studio','dialogue','files.mjs')));
const componentPath=join(root,'budget','standalone-catalogue.mjs');
const standaloneCatalogue=existsSync(componentPath)?(await import(pathToFileURL(componentPath))).serveComponentCatalogue:null;
const libraryJournalFile=join(root,'studio','dialogue','library-conversation-store.mjs');
let libraryJournalDb,libraryJournal,temporaryLibraryDb,temporaryLibrary;
const temporaryScopes=new Map(),temporaryLifetime=30*60*1000;
function clearLibraryScope(scope){
  if(!temporaryScopes.delete(scope))return;
  temporaryLibraryDb.prepare('DELETE FROM library_conversation WHERE scope=?').run(scope);
}
function expireLibraryScopes(){
  for(const [scope,until] of temporaryScopes)if(until<=Date.now())clearLibraryScope(scope);
}
let publicAtlas;
async function atlasAsset(path){
  if(!path.startsWith('/assemblies/atlas/'))return null;
  if(!publicAtlas){
    const {atlasAssets}=await import(pathToFileURL(join(root,'studio/assembly-atlas/register.mjs')));
    publicAtlas=atlasAssets();
  }
  return Object.hasOwn(publicAtlas,path)?publicAtlas[path]:null;
}
function homePage(download,account,cloud,guestProject,admin){
  if(!sharedHome)return landing(download);
  let html=sharedHome.replace('data-studio-delivery="windows"','data-studio-delivery="hosted"')
    .replace('https://studio.oneregeneration.life/login','/login');
  if(account||guestProject){
    const resume=guestProject?'<a class="'+(account?'home-signin':'home-primary')+'" href="/p/'+
      encodeURIComponent(guestProject.id)+'/design/?mode=edit">Resume '+esc(guestProject.name)+'</a>':'';
    let controls=account?'<a class="home-primary" href="/projects">Projects</a><a class="home-signin" href="/storage">Storage settings</a>'+resume:
      resume+'<a class="home-signin" href="/projects">All projects</a><a class="home-signin" href="/login">Sign in</a>';
    if(admin)controls+='<a class="home-signin" href="/admin/accounts">Administration</a>';
    if(account&&!cloud&&!guestProject)controls+='<form action="/guest" method="post"><button class="home-primary">Open a temporary project</button></form>';
    html=html.replace(/<div class="home-actions">[\s\S]*?<\/div>/,()=>'<div class="home-actions">'+controls+'</div>')
      .replace(/<p class="home-account" data-hosted>[\s\S]*?<\/p>/,'');
  }
  if(!download)html=html.replace(/<a data-hosted href="\/download\/windows">[\s\S]*?<\/a>/,'');
  return html;
}
const {fingerprint,inspectTransfer,makeTransfer,stageProject}=await import(pathToFileURL(join(root,'studio/project-transfer.mjs')));
const storage=projectStorage({accounts,services,data,checkSpace,inspectTransfer,stageProject,makeTransfer,fingerprint});
const savedService=join(root,'studio','assembly-atlas','saved-service.mjs');
let assemblyDb,assemblyLibrary,assemblyLimit,assemblyUpload=false,publishedLibrary;
if(existsSync(savedService)){
  const {openAssemblyLibrary,assemblyBodyLimit}=await import(pathToFileURL(savedService));
  assemblyLimit=assemblyBodyLimit;
  if(!Number.isSafeInteger(assemblyLimit)||assemblyLimit<=0||assemblyLimit>36*1024*1024)throw Error('Invalid Assembly Library request limit.');
  if(standaloneCatalogue){
    const geometryModule=join(root,'studio','assembly-atlas','public-geometry.mjs');
    const projectPublicGeometry=existsSync(geometryModule)?(await import(pathToFileURL(geometryModule))).projectPublicGeometry:null;
    publishedLibrary=openPublishedLibrary({data,serveComponentCatalogue:standaloneCatalogue,openAssemblyLibrary,assemblyLimit,readBody,checkSpace,projectPublicGeometry});
    await publishedLibrary.initialize(origin);
  }
  assemblyDb=new DatabaseSync(join(data,'assemblies.sqlite'));
  assemblyDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  assemblyLibrary=openAssemblyLibrary(assemblyDb);
}
if(standaloneCatalogue&&assemblyLibrary&&existsSync(libraryJournalFile)){
  const {openLibraryConversations}=await import(pathToFileURL(libraryJournalFile));
  libraryJournalDb=new DatabaseSync(join(data,'library-dialogue.sqlite'));
  const authorized=owner=>{
    const access=accounts.access(owner),info=accounts.guestInfo(owner);
    if(!(access.cloud&&!access.disabled)&&!(info?.until>Date.now()))throw new Problem(403,'Library access changed.');
  };
  const privateComponents=(owner,input)=>{
    authorized(owner);
    const url=new URL('/components/catalogue.json',origin);
    return standaloneCatalogue(new Request(url,input&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}),
      {directory:join(data,'account-libraries',owner),editable:true});
  };
  const privateAssemblies=(owner,input)=>{
    authorized(owner);
    return assemblyLibrary(new Request(new URL('/api/assembly-library',origin),
      input&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}),owner);
  };
  libraryJournal=openLibraryConversations(libraryJournalDb,{
    readCatalogue:async owner=>(await privateComponents(owner)).json(),
    readAssemblies:async owner=>(await (await privateAssemblies(owner)).json()).assemblies,
    resolveAssembly:async(owner,id)=>{
      const all=(await (await privateAssemblies(owner)).json()).assemblies;
      if(all.some(row=>row.id===id))return all.find(row=>row.id===id);
      if(!/^[a-z0-9-]{1,100}$/.test(id)||id.startsWith('saved-'))return null;
      const raw=await atlasAsset('/assemblies/atlas/catalogue.json');
      const atlas=JSON.parse(raw.body),study=atlas.studies.find(entry=>entry.id===id);
      if(!study)return null;
      const destination='saved-override-'+id;
      return {...(all.find(entry=>entry.id===destination)||{id:destination,name:study.name,description:study.what||'',
        categoryIds:study.categoryIds,components:study.componentIds.map(key=>atlas.components.find(item=>item.id===key)?.name).filter(Boolean),
        sources:[],geometry:null,revision:0}),originalId:id};
    },
    saveCatalogue:(owner,input)=>{checkSpace(data,'new',Boolean(accounts.guestInfo(owner)));return privateComponents(owner,input);},
    saveAssembly:(owner,input)=>{checkSpace(data,'new',Boolean(accounts.guestInfo(owner)));return privateAssemblies(owner,input);}
  });
  temporaryLibraryDb=new DatabaseSync(':memory:');
  const requireCloud=()=>{throw new Problem(403,'Saving a reusable library entry requires cloud storage. You can ask questions in this temporary conversation.');};
  temporaryLibrary=openLibraryConversations(temporaryLibraryDb,{
    readCatalogue:async()=>(await standaloneCatalogue(new Request(new URL('/components/catalogue.json',origin)),{directory:null,editable:false})).json(),
    readAssemblies:()=>[],saveCatalogue:requireCloud,saveAssembly:requireCloud
  });
}
const commit=process.env.RENDER_GIT_COMMIT;
const health=JSON.stringify({status:'ok',gateway:'2026-12-11.workspace-web.4',studioRelease:releaseInfo.studioRelease,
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
let issuedRelease;
if(releaseLink){
  const metadata=JSON.parse(readFileSync(process.env.STUDIO_RELEASE_RECORD,'utf8'));
  const edition=releaseInfo.studioRelease,expected='/1regen/design-build-studio/releases/download/'+edition+'/Design-and-Build-Studio-'+edition+'-Windows-x64.zip';
  if(metadata.edition!==edition||metadata.download!==releaseLink.href||releaseLink.pathname!==expected||
      !Number.isSafeInteger(metadata.bytes)||metadata.bytes<1||!(/^[a-f0-9]{64}$/.test(metadata.sha256)))
    throw Error('The running Studio and Windows download release do not match.');
  issuedRelease={edition,download:metadata.download,bytes:metadata.bytes,sha256:metadata.sha256};
}
if(releaseLink&&(releaseLink.protocol!=='https:'||releaseLink.hostname!=='github.com'||releaseLink.port||releaseLink.username||releaseLink.password||releaseLink.search||releaseLink.hash||!/^\/[\w.-]+\/[\w.-]+\/releases\/download\/[\w.-]+\/[\w.-]+\.zip$/i.test(releaseLink.pathname)))throw Error('Choose the HTTPS URL of the pinned GitHub Release ZIP.');
if(zip&&(!isAbsolute(zip)||!zip.toLowerCase().endsWith('.zip')||!statSync(zip).isFile()))throw Error('STUDIO_WINDOWS_ZIP must be an absolute path to the approved ZIP.');
const publicFiles=new Map(['home.css','workspace.css','workspace.js','browser-local.js','first-admin.js','project-import.mjs'].map(name=>['/hosted/'+name,{type:name.endsWith('css')?'text/css':'text/javascript',bytes:readFileSync(new URL(name,import.meta.url))}]));
for(const name of ['studio-shell.js','studio-shell.css','projects-dashboard.mjs','projects-dashboard.css']){
  const path=join(root,'studio','guide',name);
  if(existsSync(path))publicFiles.set('/guide/'+name,{type:name.endsWith('.css')?'text/css':'text/javascript',bytes:readFileSync(path)});
}
const componentSyncPath=join(root,'budget','component-sync.mjs');
const componentSync=existsSync(componentSyncPath)?await import(pathToFileURL(componentSyncPath)):null;
const cap=12*1024*1024;
async function readBody(req,max){
  if(Number(req.headers['content-length'])>max)throw new Problem(413,'This request is too large.');
  const chunks=[];let n=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){n+=chunk.length;if(n>max)throw new Problem(413,'This request is too large.');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
const adapterFile=join(root,'studio','personal-provider.mjs');
if(existsSync(adapterFile)){
  const key=process.env.STUDIO_PROVIDER_VAULT_KEY;
  if(key&&!/^[a-f0-9]{64}$/i.test(key))throw Error('Set a 32-byte hosted provider vault key in hexadecimal.');
  const operatorKey=process.env.STUDIO_OPERATOR_OPENAI_API_KEY;
  const operator=operatorKey?{key:operatorKey,model:process.env.STUDIO_OPERATOR_MODEL||'gpt-5-mini'}:null;
  const limit={account:Number(process.env.STUDIO_OPERATOR_ACCOUNT_READINGS||10),total:Number(process.env.STUDIO_OPERATOR_TOTAL_READINGS||100)};
  providers=await hostedProviders({accounts,adapter:await import(pathToFileURL(adapterFile)),readBody,
    masterKey:key&&Buffer.from(key,'hex'),operator,limit});
}
function providerSetup(setting){
  if(!setting)return null;
  try{
    const {sha256,expires}=JSON.parse(setting);
    if(/^[a-f0-9]{64}$/.test(sha256||'')&&Number.isSafeInteger(expires)&&expires<=Date.now()+2*60*60*1000)
      return {sha256,expires,hash:Buffer.from(sha256,'hex')};
  }catch{}
  return null;
}
const operatorSetup=providerSetup(process.env.STUDIO_OPERATOR_PROVIDER_SETUP);
const publicPolicy="default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
let sweeping=false;
async function sweep(){
  expireLibraryScopes();
  if(sweeping)return;
  sweeping=true;
  try{
    for(const {id} of accounts.expireGuests()){
      if(!/^[a-f0-9-]{36}$/.test(id)||!await services.release(id))continue;
      const folder=join(data,'projects',id);
      try{
        for(const file of ['project.sqlite','component-catalogue.sqlite'].flatMap(db=>['','-wal','-shm','-journal'].map(suffix=>db+suffix))){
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
async function saving(owner,operation){
  if(writing.size>=4||writing.has(owner))throw new Problem(429,'Another save is in progress. Try again shortly.');
  writing.add(owner);
  try{return await operation();}finally{writing.delete(owner);}
}
async function deviceLibrary({path,method,principal,guard,request,url}){
  if(!['GET','POST'].includes(method))throw new Problem(405,'Use a library sync operation.');
  const owner=principal.owner;
  const perform=async()=>{
    guard();
    if(path==='components'&&componentSync){
      let patch;
      if(method==='POST'){
        if(request.headers['content-type']!=='application/json')throw new Problem(415,'Choose a component sync change.');
        const bytes=await readBody(request,24*1024*1024);
        try{patch=JSON.parse(bytes);}catch{throw new Problem(400,'Invalid component sync change.');}
        checkSpace(data,'new',false,bytes.length);
      }
      guard();
      const directory=join(data,'account-libraries',owner);
      mkdirSync(directory,{recursive:true,mode:0o700});
      const scope=componentSync.componentSyncScope(url.origin,owner);
      const catalogue=componentSync.openComponentSync(join(directory,'component-catalogue.sqlite'),scope);
      try{return Response.json(method==='GET'?catalogue.read():catalogue.applyPatch(patch));}
      finally{catalogue.close();}
    }
    if(path==='assemblies'&&assemblyLibrary){
      if(method==='GET')return assemblyLibrary(new Request(new URL('/api/assembly-library'+url.search,url)),owner);
      if(assemblyUpload)throw new Problem(429,'Another library save is in progress. Try again shortly.');
      if(request.headers['content-type']!=='application/json')throw new Problem(415,'Choose an assembly sync change.');
      assemblyUpload=true;
      try{
        const bytes=await readBody(request,assemblyLimit);
        checkSpace(data,'new',false,bytes.length);guard();
        return await assemblyLibrary(new Request(new URL('/api/assembly-library',url),{method,headers:{'content-type':'application/json'},body:bytes}),owner);
      }finally{assemblyUpload=false;}
    }
    throw new Problem(404,'Private library operation unavailable.');
  };
  return method==='POST'?saving(owner,perform):perform();
}
const deviceDesigner=providers&&{
  status:owner=>providers.settings(owner,{route:'managed',action:'status'}),
  turn:(owner,payload,guard)=>providers.readForAccount(owner,'managed',payload,()=>{guard();return true;})
};
const devicePublication=publishedLibrary&&(({request,url,operation,principal,guard})=>{
  const canPublish=()=>{guard();return accounts.access(principal.owner).admin;};
  return publishedLibrary.handle(request,new URL('/api/published-library/'+operation,url),canPublish);
});
const handleDevice=deviceRoutes({devices:accounts.devices,libraries:deviceLibrary,designer:deviceDesigner,publication:devicePublication,readBody,uploadLimit:cap,storage:{...storage,
  create:(owner,...args)=>saving(owner,()=>storage.create(owner,...args)),
  update:(owner,...args)=>saving(owner,()=>storage.update(owner,...args))
}});
const server=createServer(async(req,res)=>{
  let writer,browserAccount,releaseAssemblyUpload=false;
  const reply=(status,type,body,headers={})=>{
    if(type.startsWith('text/html')&&typeof body==='string'){
      if(body.includes('/guide/studio-shell.js')&&res.getHeader('Content-Security-Policy')===publicPolicy)
        res.setHeader('Content-Security-Policy',publicPolicy+"; frame-src 'self'");
      if(!body.includes('data-signed-out'))
        body=body.replace('</head>','<script src="/hosted/browser-session.js"'+(browserAccount?' data-account="'+browserAccount+'"':'')+'></script></head>');
    }
    res.writeHead(status,{'Content-Type':type,...headers});
    res.end(req.method==='HEAD'?undefined:body);
  };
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
    if(u.pathname==='/api/release'&&reading&&issuedRelease)
      return reply(200,'application/json',JSON.stringify(issuedRelease));
    if(u.pathname==='/hosted/browser-session.js'&&reading)
      return reply(200,'text/javascript; charset=utf-8',readFileSync(new URL('./browser-session.js',import.meta.url)));
    const deviceRequest=u.pathname.startsWith('/api/device-sync/');
    if(!deviceRequest&&!reading&&req.headers.origin!==authority.origin)throw new Problem(403,'Use this Studio to make changes.');
    const secure=authority.protocol==='https:',cookies=secure?'__Host-studio':'studio_local',guestCookie=cookies+'-guest';
    const cookie=(value,age,name=cookies)=>name+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+age+(secure?'; Secure':'');
    if(trafficGate&&await trafficGate(req,res))return;
    if(portableReader&&portableReader(req,res,u.pathname,bytes=>trafficGate?.reserveReader?.(req,bytes)!==false))return;
    if(deviceRequest){await handleDevice({request:req,url:u,reply});return;}
    if(u.pathname==='/api/admin/ai-bootstrap'){
      if(method!=='POST'||!operatorSetup||!providers||
        authority.origin!==(local?origin.origin:'https://studio.oneregeneration.life'))
        throw new Problem(404,'Studio AI setup is unavailable.');
      const proof=/^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1];
      if(!proof||Date.now()>=operatorSetup.expires||
        !timingSafeEqual(operatorSetup.hash,createHash('sha256').update(proof).digest()))
        throw new Problem(403,'Studio AI setup is unavailable.');
      if(req.headers['content-type']!=='application/json')throw new Problem(415,'Use the private Studio AI setup.');
      let input;
      try{input=JSON.parse(await readBody(req,4096));}
      catch(error){if(error.status)throw error;throw new Problem(400,'Enter a provider and model.');}
      const {route,code,model}=input||{};
      const result=await providers.bootstrapOperator(operatorSetup.sha256,operatorSetup.expires,{route,code,model});
      return reply(200,'application/json',JSON.stringify(result));
    }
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
      if(entry)return reply(200,entry.mime,method==='HEAD'?'':workbenchResponseBody(u.pathname,entry,false));
    }
    const tokens=(req.headers.cookie||'').split(';').map(c=>c.trim());
    const readCookie=name=>tokens.find(c=>c.startsWith(name+'='))?.slice(name.length+1);
    const session=readCookie(cookies),account=accounts.user(session);
    if(/^[a-f0-9-]{36}$/i.test(account||''))browserAccount=account;
    const guestSession=readCookie(guestCookie),guest=accounts.user(guestSession);
    const info=guest&&accounts.guestInfo(guest);
    const download=Boolean(zip||releaseLink), roles=accounts.access(account);
    const form=async()=>{if(!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))throw new Problem(415,'Use the account or project form.');return Object.fromEntries(new URLSearchParams((await readBody(req,8192)).toString()));};
    if(u.pathname===firstAdminPath||u.pathname.startsWith(firstAdminPath+'/')){
      if(!adminSetup)throw new Problem(404,'This private setup is unavailable.');
      return await adminSetup.handle({req,u,authority,reading,account,readCookie,readBody,form,reply,redirect,hostedPage,
        actor:()=>accounts.user(session)});
    }
    if(u.pathname.startsWith('/api/published-library/')&&publishedLibrary){
      const canPublish=()=>Boolean(account&&accounts.user(session)===account&&accounts.access(account).admin);
      const answer=await publishedLibrary.handle(req,u,canPublish);
      if(answer){
        const headers=Object.fromEntries(answer.headers);
        const type=headers['content-type']||'application/json';
        delete headers['content-type'];
        if(method==='HEAD')return reply(answer.status,type,'',headers);
        return reply(answer.status,type,Buffer.from(await answer.arrayBuffer()),headers);
      }
    }
    if(reading&&(u.pathname==='/'||u.pathname==='/home'))
      return sharedHome?reply(200,'text/html; charset=utf-8',homePage(download,account,roles.cloud,info?accounts.list(guest)[0]:null,roles.admin)):hostedPage(200,landing(download));
    if(u.pathname==='/start'&&reading&&startPage){
      if(account&&roles.cloud||info&&accounts.guidedGuest(guest))return reply(200,'text/html; charset=utf-8',startPage);
      return hostedPage(200,guestStart(Boolean(info)));
    }
    if(u.pathname==='/guest'&&method==='POST'){
      const {model,next}=await form(),guided=next==='start'&&Boolean(startPage),dashboard=next==='projects';
      if(account&&roles.cloud)return redirect(guided?'/start':'/projects');
      if(info)return redirect(guided?'/start':dashboard?'/projects':'/p/'+accounts.list(guest)[0].id+'/design/?mode=edit');
      checkSpace(data,'new',true);
      const opened=accounts.beginGuest(req.socket.remoteAddress||'',guided?'custom':model||'shed',guided);
      return redirect(guided?'/start':dashboard?'/projects':'/p/'+opened.id+'/design/?mode=edit',{'Set-Cookie':cookie(opened.session,604800,guestCookie)});
    }
    const browserScope=account&&accounts.draftScope(session);
    const browserActor=account||(info&&guest),browserSession=account?session:guestSession;
    const projectScope=browserActor&&accounts.draftScope(browserSession);
    const browserLease=id=>browserActor&&accounts.browserProject(browserActor,projectScope,id);
    if(['/login','/register'].includes(u.pathname)){
      const register=u.pathname==='/register';
      const setup=u.searchParams.get('setup')==='administrator';
      if(setup&&!adminSetup?.browser(authority,readCookie))return redirect(firstAdminPath);
      const separate=!register&&u.searchParams.get('separate')==='1';
      if(reading){
        let html=signIn(register,'',Boolean(info),separate,setup);
        if(!account&&u.searchParams.has('signed-out'))html=html.replace('</head>','<script src="/hosted/browser-session.js" data-signed-out></script></head>');
        return hostedPage(200,html);
      }
      if(method!=='POST')throw new Problem(405,'Use the sign-in form.');
      try{
        const claiming=info&&!separate&&!setup,fields=await form();
        if(setup&&(account||!adminSetup.matchesEmail(fields.email)))
          throw new Problem(403,account?'Sign out of the current Studio account before continuing.':'Use the email designated for this administrator setup.');
        const value=await accounts.authenticate(setup?{email:fields.email,password:fields.password}:fields,
          register,req.socket.remoteAddress||'',claiming?guestSession:null);
        if(session){
          if(account)accounts.endBrowserProjects(account,browserScope);
          accounts.logout(session);
        }
        const headers=[cookie(value,604800)];
        if(claiming)headers.push(cookie('',0,guestCookie));
        return redirect(setup?firstAdminPath:'/projects',{'Set-Cookie':headers});
      }catch(e){if(!e.status)throw e;return reply(e.status,'text/html; charset=utf-8',signIn(register,e.message,Boolean(info),separate,setup));}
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
    function accountStorage(pairing,purpose){
      const operator=accounts.aiAccess(account).operator;
      return storagePage(roles,Boolean(info),{available:providers?.offering(account,'openai'),operator},{
        list:roles.cloud?accounts.devices.list(account):[],
        publicationList:roles.admin?accounts.devices.list(account,'publication'):[],
        designerList:operator?accounts.devices.list(account,'designer'):[],
        pairing:purpose==='cloud'?pairing:undefined,designerPairing:purpose==='designer'?pairing:undefined,
        publicationPairing:purpose==='publication'?pairing:undefined
      });
    }
    if(u.pathname==='/storage'&&reading)
      return account?hostedPage(200,accountStorage()):redirect('/login');
    if(u.pathname==='/storage/models'||u.pathname==='/admin/ai'){
      if(!account)return redirect('/login');
      const shared=u.pathname==='/admin/ai';
      if(shared&&!roles.admin)throw new Problem(403,'Administrator access required.');
      if(!providers||!shared&&!providers.offering(account,'openai'))
        throw new Problem(503,'AI connection settings are temporarily unavailable.');
      const current=()=>accounts.user(session)===account;
      let status='',error='',http=200;
      if(!reading){
        if(method!=='POST')throw new Problem(405,'Use the model settings form.');
        const input=await form();
        if(!current())throw new Problem(403,'Sign in again to manage your connection.');
        try{
          const result=await (shared?providers.operatorSettings(account,input,current):providers.settings(account,input,current));
          status=result.status;
        }catch(failure){
          if(!failure.status)throw failure;
          error=failure.message;http=failure.status;
        }
      }
      if(!current()||shared&&!accounts.access(account).admin)throw new Problem(403,'Connection settings access changed.');
      if(shared)return hostedPage(http,operatorModelsPage(providers.operatorStatus(),status,error));
      const models=await Promise.all(['openai','anthropic'].map(route=>providers.settings(account,{route,action:'status'})));
      const managed=providers.offering(account,'managed')?await providers.settings(account,{route:'managed',action:'status'}):null;
      return hostedPage(http,modelSettingsPage(models,status,error,managed,roles.admin));
    }
    if(u.pathname==='/storage/device'&&method==='POST'){
      if(!account)throw new Problem(403,'Sign in to manage Windows devices.');
      const {action,id}=await form();
      if(accounts.user(session)!==account)throw new Problem(403,'Sign in again to manage devices.');
      const purpose=/^(?:issue|revoke)-(designer|publication)$/.exec(action||'')?.[1]||'cloud';
      const access=accounts.access(account);
      const allowed=purpose==='designer'?accounts.aiAccess(account).operator:purpose==='publication'?access.admin:access.cloud;
      if(!allowed)throw new Problem(403,'Your account does not have access to this Windows connection.');
      if(['issue','issue-designer','issue-publication'].includes(action)){
        const pairing=accounts.devices.issue(account,purpose);
        if(!pairing)throw new Problem(403,'Windows device access changed.');
        return hostedPage(200,accountStorage(pairing,purpose));
      }
      if(!['revoke','revoke-designer','revoke-publication'].includes(action)||!accounts.devices.revoke(account,id,purpose))throw new Problem(404,'Device unavailable.');
      return redirect('/storage');
    }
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
    if(reading&&(u.pathname==='/admin'||u.pathname==='/admin/libraries')){
      if(!roles.admin)throw new Problem(403,'Administrator access required.');
      if(u.pathname==='/admin')return redirect('/admin/accounts');
      return hostedPage(200,adminLibrariesPage());
    }
    if(u.pathname==='/admin/accounts'){
      if(!roles.admin)throw new Problem(403,'Administrator access required.');
      if(reading)return hostedPage(200,adminPage(accounts.adminAccounts(account)));
      if(method==='POST'){
        const {action,target,email,cloud,confirmation}=await form(),actor=accounts.user(session);
        if(action==='invite')return hostedPage(200,adminPage(accounts.adminAccounts(actor),accounts.adminInvite(actor)));
        if(action==='add')return hostedPage(200,adminPage(accounts.adminAccounts(actor),accounts.addAccount(actor,email,cloud==='yes')));
        const aiAction=/^(operator)-(on|off)$/.exec(action||'');
        if(aiAction)accounts.changeAiAccess(actor,target,aiAction[1],aiAction[2]==='on');
        else if(action==='remove')accounts.removeSignIn(actor,target,confirmation,owner=>writing.has(owner));
        else accounts.changeAccess(actor,target,action);
        return redirect('/admin/accounts');
      }
    }
    if(u.pathname==='/logout'&&method==='POST'){
      const setup=adminSetup?.browser(authority,readCookie)&&req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')&&
        (await form()).continueSetup==='yes';
      if(account)accounts.endBrowserProjects(account,browserScope);
      accounts.logout(session);clearLibraryScope(browserScope);await sweep();
      return redirect(setup?'/login?signed-out=1&setup=administrator':'/login?signed-out=1',
        {'Set-Cookie':cookie('',0),'Clear-Site-Data':'"cache"'});
    }
    if(info&&(u.pathname==='/guest-project'||(!account&&u.pathname==='/projects'))&&reading){
      const row=accounts.list(guest)[0];
      return hostedPage(200,account?guestProjects(row,info.until):
        browserLocalDashboard(projects([],download,{cloud:false,guest:true},row),'guest-browser'));
    }
    if(!account&&!info){
      if(reading&&u.pathname==='/projects')return hostedPage(200,signedOutProjects());
      throw new Problem(401,guestSession?'Your guest session has ended. Open Studio to start again, or sign in to reopen a project you kept.':'Use the original guest browser or sign in to open this project.');
    }
    if(u.pathname==='/api/browser-projects/open'&&method==='POST'){
      if(!browserActor)throw new Problem(401,'Open the guest Dashboard or sign in.');
      return await saving(browserActor,async()=>{
        const opened=await openBrowserProject({req,account:browserActor,session:browserSession,accounts,data,readBody,checkSpace,inspectTransfer,stageProject,sweep});
        return reply(201,'application/json',JSON.stringify(opened));
      });
    }
    if(reading&&u.pathname==='/projects'){
      let html=projects(roles.cloud?accounts.list(account):[],download,roles);
      if(info)html=html.replace('</main>','<p><a href="/guest-project">Return to separate guest project</a></p></main>');
      if(account)html=browserLocalDashboard(html,account);
      return hostedPage(200,html);
    }
    const assemblyRoute=u.pathname==='/api/assembly-library'||/^\/p\/[a-f0-9-]{36}\/api\/assembly-library$/.test(u.pathname);
    if(assemblyRoute&&assemblyLibrary){
      const scope=u.pathname.split('/')[2];
      const owner=u.pathname.startsWith('/p/')?
        (account&&accounts.owned(account,scope)?.owner)||(info&&accounts.owned(guest,scope)?.owner)||(reading&&browserLease(scope)?.owner):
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
    if(u.pathname==='/api/library-conversation'&&libraryJournal){
      const owner=account||(info&&guest);
      if(!owner)throw new Problem(401,'Sign in or start a private temporary session.');
      const temporary=Boolean(account&&!roles.cloud);
      const scope=temporary?browserScope:owner;
      const active=()=>account?accounts.user(session)===owner&&Boolean(accounts.access(owner).cloud)===!temporary:accounts.user(guestSession)===owner;
      if(!scope||!active())throw new Problem(403,'Library access changed. Sign in again.');
      const journal=temporary?temporaryLibrary:libraryJournal;
      const readers=account?['managed','openai','anthropic'].filter(route=>providers?.offering(account,route)):[];
      const states=await Promise.all(readers.map(async route=>[route,await providers.settings(account,{route,action:'status'})]));
      const metadata={readers,readerStates:Object.fromEntries(states),temporary,...(account&&{readerPreference:'studio.hosted.reader.'+browserScope})};
      expireLibraryScopes();
      if(reading)return reply(200,'application/json',JSON.stringify({...journal.read(scope),...metadata}));
      if(method!=='POST'||!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Use the library chat form.');
      return await saving(owner,async()=>{
        const bytes=await readBody(req,temporary?32*1024:owner===guest?4*1024*1024:intakeBytes);
        if(!temporary)checkSpace(data,'new',owner===guest,bytes.length);
        let input;try{input=JSON.parse(bytes);}catch{throw new Problem(400,'Invalid library message.');}
        if(!active())throw new Problem(403,'Library access changed. Sign in again.');
        if(input?.reader&&input.reader!=='offline'&&!readers.includes(input.reader))
          throw new Problem(403,'Choose a Designer connection available to this account.');
        if(temporary){
          if(input?.files?.length)throw new Problem(400,'Open a project to use files with Designer.');
          if(!temporaryScopes.has(scope)&&temporaryScopes.size>=128)throw new Problem(429,'Temporary library conversations are busy. Try again later.');
          temporaryScopes.set(scope,Date.now()+temporaryLifetime);
        }
        const answer=await journal.turn(scope,input,{readConnected:(route,payload)=>providers.readForAccount(account,route,payload,active)});
        if(!active())throw new Problem(403,'Library access changed. Sign in again.');
        return reply(200,'application/json',JSON.stringify({...answer,...metadata}));
      });
    }
    if(u.pathname==='/api/project-intake'&&method==='POST'&&startPage){
      const owner=roles.cloud?account:info&&accounts.guidedGuest(guest)&&guest;
      if(!owner)throw new Problem(403,'Sign in with cloud storage or start a new temporary project.');
      const temporary=owner===guest;
      const authorize=()=>{
        if(accounts.user(temporary?guestSession:session)!==owner||!temporary&&!accounts.access(owner).cloud)
          throw new Problem(403,'Project access changed. Sign in again.');
      };
      if(!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Choose the project brief form.');
      return await saving(owner,async()=>{
        const bytes=await readBody(req,temporary?4*1024*1024:intakeBytes);
        let payload,sources;
        try{payload=JSON.parse(bytes);sources=mergeSources([],payload.files);}catch(error){throw new Problem(400,error.message);}
        const {name,brief,intake}=payload;
        if(typeof name!=='string'||!name.trim()||name.length>100||typeof brief!=='string'||brief.length>8000||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(intake||'')||!brief.trim()&&!sources.length)
          throw new Problem(400,'Enter a project name and a brief or source file.');
        authorize();
        const content=createHash('sha256').update(JSON.stringify({name,brief,files:payload.files})).digest('hex');
        const id=temporary?accounts.setGuidedGuest(owner,name,intake,content):accounts.projectOperation(owner,'intake',intake,content);
        checkSpace(data,id,temporary,bytes.length);
        if(!accounts.owned(owner,id))accounts.create(owner,name,'custom',id);
        const row=accounts.owned(owner,id);
        await services.use({...row,guest:temporary},async upstream=>{
          authorize();
          const result=await fetch(upstream+'/api/dialogue/sources',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
            signal:AbortSignal.timeout(35000),body:JSON.stringify({revision:0,brief,files:payload.files,intake})});
          if(!result.ok){const problem=await result.json().catch(()=>null);throw new Problem(result.status,problem?.error||'Studio could not save the brief.');}
          authorize();
        });
        return reply(201,'application/json',JSON.stringify({href:'/p/'+id+'/design/'}));
      });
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
        const existing=new Set(accounts.list(account).map(row=>row.name.toLocaleLowerCase()));
        const label=name.slice(0,100);
        let distinct=label,n=1;
        while(existing.has(distinct.toLocaleLowerCase())){
          const suffix=n===1?' · imported copy':' · imported copy '+n;
          distinct=name.slice(0,100-suffix.length)+suffix;
          n++;
        }
        accounts.create(account,distinct,file.project.model,id,file.project.id);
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
    const project=scoped&&((account&&accounts.owned(account,scoped[1]))||(info&&accounts.owned(guest,scoped[1]))||browserLease(scoped[1]));if(!project)throw new Problem(404,'Project or page unavailable.');
    project.guest=Boolean(project.browserTemporary||info&&project.owner===guest);
    const stillOwned=()=> project.browserTemporary ?
      accounts.user(browserSession)===browserActor&&browserLease(project.id) :
      accounts.user(project.guest?guestSession:session)===project.owner&&accounts.owned(project.owner,project.id);
    const path=scoped[2];
    if(path==='/api/project-name'&&method==='POST'){
      if(req.headers['content-type']!=='application/json')throw new Problem(415,'Use Rename project from Projects.');
      let input;
      try{input=JSON.parse(await readBody(req,4096));}
      catch(error){if(error.status)throw error;throw new Problem(400,'Enter a project name.');}
      if(!stillOwned())throw new Problem(403,'Project access changed.');
      const name=accounts.rename(project.owner,project.id,input?.previous,input?.name);
      services.rename(project.id,name);
      return reply(200,'application/json',JSON.stringify({name}));
    }
    if(path==='/api/browser-projects/close'&&method==='POST'&&project.browserTemporary){
      if(writing.has(project.owner))throw new Problem(409,'Wait until the current save finishes.');
      accounts.endBrowserProjects(browserActor,projectScope,project.id);await sweep();
      return reply(204,'text/plain','');
    }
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
    if((path==='/api/storage/export'||project.browserTemporary&&path==='/api/browser-projects/export')&&reading){
      const bytes=await services.use(project,async upstream=>{
        const answer=await fetch(upstream+'/api/project-checkpoint',{redirect:'error',signal:AbortSignal.timeout(20000)});
        if(!answer.ok)throw new Problem(502,'Studio could not read the current project.');
        const file=await answer.json();
        if(!stillOwned())throw new Problem(409,'Project access changed. Reopen Your Projects.');
        return makeTransfer([{key:project.id,name:project.name,file}]);
      });
      if(path==='/api/browser-projects/export')requireReopenable(bytes);
      return reply(200,'application/octet-stream',bytes,{'Content-Disposition':'attachment; filename="Studio-project.studio"'});
    }
    if(path==='/api/copy-sources'&&reading)return reply(200,'application/json','[]');
    if(path==='/api/dialogue/reader'&&reading&&!portableReader)return reply(200,'application/json','{"fast":false,"handwriting":false,"visual":false,"precedent":false}');
    if(path==='/api/dialogue/connection'&&method==='POST'&&providers){
      if(!account)throw new Problem(401,'Sign in to use a connected Designer reader.');
      if(!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Use the connection form.');
      let input;try{input=JSON.parse(await readBody(req,4096));}catch(error){if(error.status)throw error;throw new Problem(400,'Invalid model connection request.');}
      if(accounts.user(session)!==account)throw new Problem(403,'Sign in again to manage your connection.');
      return reply(200,'application/json',JSON.stringify(await providers.settings(account,input,()=>accounts.user(session)===account)));
    }
    if(!permitted(path,method))throw new Problem(404,'This operation is unavailable in the hosted edition.');
    let body,providerRoute;
    if(!reading){
      if(!req.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Expected JSON.');
      if(writing.size>=4||writing.has(project.owner))throw new Problem(429,'Another save is in progress. Try again shortly.');
      writer=project.owner;writing.add(writer);
      body=await readBody(req,project.guest?4*1024*1024:cap);
      checkSpace(data,project.id,project.guest,body.length);
      if(path==='/api/dialogue/turn'){
        let turn;try{turn=JSON.parse(body);}catch{throw new Problem(400,'Invalid project message.');}
        if(!turn||typeof turn!=='object'||Array.isArray(turn))throw new Problem(400,'Invalid project message.');
        if(turn.reader&&turn.reader!=='offline'){
          if(!account||!providers?.offering(account,turn.reader))throw new Problem(403,'This Studio account does not have access to that Designer reader.');
          providerRoute=turn.reader;
        }else if(turn.research)throw new Problem(400,'Web research needs a connected reader.');
        turn.reader=providerRoute||'offline';turn.research=Boolean(providerRoute&&providerRoute!=='managed'&&turn.research);body=Buffer.from(JSON.stringify(turn));
      }
    }
    if(!stillOwned())throw new Problem(409,'Project access changed. Reopen Your Projects.');
    await services.use(project,async upstream=>{
      if(!stillOwned())throw new Problem(409,'Project access changed. Reopen Your Projects.');
      const headers={};
      for(const name of ['content-type','x-studio-design-revision','x-studio-foundation-version','x-studio-foundation-revision'])if(req.headers[name])headers[name]=req.headers[name];
      const ask=()=>fetch(upstream+path+u.search,{method,headers,body,redirect:'manual',signal:AbortSignal.timeout(providerRoute?200000:45000)});
      let answer;
      try{answer=providerRoute?await providers.reading(project.id,account,providerRoute,()=>Boolean(stillOwned()&&accounts.user(session)===account),ask):await ask();}
      catch(error){
        const reset=['ECONNRESET','UND_ERR_SOCKET'].includes(error.cause?.code);
        if(!project.browserTemporary||!reading||!reset||!stillOwned())throw error;
        answer=await ask();
      }
      if(!stillOwned()){
        await answer.body?.cancel();
        throw new Problem(409,'Project access changed. Reopen Your Projects.');
      }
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
        const scope=accounts.draftScope(project.browserTemporary?browserSession:project.guest?guestSession:session);
        let bytes=browserAsset(path,type,Buffer.from(await answer.arrayBuffer()),project.id,scope,{
          personal:Boolean(providers?.offering(account,'openai')),operator:Boolean(providers?.offering(account,'managed'))
        });
        if(/text\/html/i.test(type)){
          const storage=project.browserTemporary?'browser':project.guest?'guest':'cloud';
          bytes=bytes.toString().replace(/<body\b/i,tag=>tag+' data-studio-project-name="'+esc(project.name)+
            '" data-studio-storage="'+storage+'"');
        }
        if(/text\/html/i.test(type)&&['/','/index.html','/design/','/design/index.html'].includes(path)){
          if(project.browserTemporary)
            bytes=browserLocalEditor(bytes.toString(),account||'guest-browser',project.id);
          else
            bytes=bytes.toString().replace(/<body\b[^>]*>/i,tag=>tag+projectFiles(project.id,project.guest?info.until:null));
        }
        return reply(answer.status,type,/text\/html/i.test(type)?bytes.toString():bytes);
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
  server.close(()=>{clearTimeout(deadline);services.close();providers?.close();accounts.close();assemblyDb?.close();publishedLibrary?.close();libraryJournalDb?.close();temporaryLibraryDb?.close();process.exit(0);});
  server.closeIdleConnections();
}
process.once('SIGTERM',close);process.once('SIGINT',close);process.on('message',m=>{if(m==='shutdown')close();});
