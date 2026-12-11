import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,statSync,statfsSync,existsSync,readdirSync} from 'node:fs';
import {join,isAbsolute,relative,sep} from 'node:path';
import {realpathSync} from 'node:fs';
import {Problem} from './accounts.mjs';

export function publicRuntime(root) {
  // These three independent markers distinguish the curated example from the private Shed release.
  let expected={
    seed:'2b16d80759ed170ec03922e9565fe01e643c4293e97cb7aa858095b37099cccc',
    inventory:'de8d254f152a891c10c9a656bd741fcef2e6a36e455af9d472668414c5ff6860',
    catalogue:'85b97b8adf94766366e8177cfd0b4e53fdd85d291eaf73572b45a958d6d1689e'
  };
  const record=process.env.STUDIO_RELEASE_RECORD;
  if(record){
    if(!isAbsolute(record))throw Error('Choose an absolute release record path.');
    const rel=relative(realpathSync(root),realpathSync(record));
    if(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))throw Error('Keep the trusted release record outside the runtime.');
    expected=JSON.parse(readFileSync(record,'utf8')).publicContent;
  }
  for(const [key,path] of Object.entries({seed:'budget/seed.json',inventory:'studio/assembly-atlas/inventory.json',catalogue:'studio/assembly-atlas/catalogue.json'})){
    if(!/^[a-f0-9]{64}$/.test(expected?.[key]||'')||createHash('sha256').update(readFileSync(join(root,path))).digest('hex')!==expected[key])throw Error('Unrecognized public content: '+path);
  }
}
export function projectServices(root,data,registerProvider) {
  const active=new Map(),limit=Number(process.env.STUDIO_MAX_PROJECT_SERVICES||3);
  if(!Number.isInteger(limit)||limit<1||limit>4)throw Error('Choose 1–4 project services.');
  function start(project) {
    if(!/^[a-f0-9-]{36}$/.test(project.owner))throw new Problem(400,'Invalid project owner.');
    const folder=join(data,'projects',project.id);
    const env={NODE_ENV:'production',SHED_BUDGET_PORT:'0',STUDIO_PROJECT_DIR:folder,
      STUDIO_PROJECT_ID:project.source||(project.model==='shed'?'shed':project.id), STUDIO_PROJECT_NAME:project.name,
      STUDIO_COMPONENT_CATALOGUE_DIR:project.browserTemporary?folder:join(data,'account-libraries',project.owner),
      STUDIO_PUBLISHED_CATALOGUE_FILE:join(data,'published-library','components.json'),
      STUDIO_WORKSPACE_ID:project.id,STUDIO_WORKSPACE_NAME:project.name,STUDIO_HUB_PORT:'1'};
    if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
    const provider=registerProvider?.(project.id);
    if(provider)Object.assign(env,provider.env);
    const child=fork(new URL('./child.mjs',import.meta.url),[join(root,'budget/server.mjs')],{cwd:root,env,silent:true,windowsHide:true,execArgv:['--max-old-space-size=192']});
    const service={child,owner:project.owner,users:0,touched:Date.now(),ready:null};
    service.ready=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(new Problem(503,'Project startup timed out.'));},45000);
      let banner='';
      child.stdout.on('data',chunk=>{
        banner=(banner+chunk).slice(-512);
        const match=banner.match(/Budget workspace: http:\/\/127\.0\.0\.1:(\d+)\/\s/);
        if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);}
      });
      child.stderr.resume();
      const stop=()=>{provider?.close();clearTimeout(timer);if(active.get(project.id)===service)active.delete(project.id);reject(new Problem(503,'Project service unavailable.'));};
      child.once('exit',stop);child.once('error',stop);
    });
    active.set(project.id,service);return service;
  }
  function retire(id,service){active.delete(id);service.child.kill();}
  const cleanup=setInterval(()=>{for(const [id,s] of active)if(!s.users&&Date.now()-s.touched>180000)retire(id,s);},30000);cleanup.unref();
  return {
    async use(project,run){
      let svc=active.get(project.id);
      if(svc&&svc.owner!==project.owner){
        if(svc.users)throw new Problem(503,'Project ownership has changed. Try again shortly.');
        await this.release(project.id);
        svc=active.get(project.id);
      }
      if(!svc){
        if(active.size>=limit){
          const idle=[...active].filter(([,s])=>!s.users&&Date.now()-s.touched>1000).sort((a,b)=>a[1].touched-b[1].touched)[0];
          if(!idle)throw new Problem(503,'Studio is busy. Try opening the project again shortly.');
          retire(...idle);
        }
        if(!existsSync(join(data,'projects',project.id,'project.sqlite')))checkSpace(data,project.id,project.guest);
        svc=start(project);
      }
      svc.users++;
      try{return await run(await svc.ready);}finally{svc.users--;svc.touched=Date.now();}
    },
    rename(id,name){
      const service=active.get(id);
      if(service?.child.connected)service.child.send({kind:'workspace-name',name},()=>{});
    },
    async release(id){
      const service=active.get(id);
      if(!service)return true;
      if(service.users)return false;
      const stopped=new Promise(done=>service.child.once('exit',done));
      retire(id,service);await stopped;return true;
    },
    close(){clearInterval(cleanup);for(const [id,s] of active)retire(id,s);}
  };
}

const methods=new Map(Object.entries({
  '/api/project':'GET','/api/project-revisions':'GET','/api/budget':'GET PUT','/api/line':'GET',
  '/api/design':'GET','/api/design-edit':'GET POST','/api/design-budget':'GET POST','/api/design-library':'GET POST',
  '/api/foundation':'GET PUT','/api/foundation-measurements':'GET','/api/dialogue':'GET','/api/dialogue/turn':'POST',
  '/api/dialogue/dome-study':'GET POST','/api/dialogue/drawing-links':'GET POST','/api/dialogue/sketches':'GET POST',
  '/api/dialogue/reader':'GET POST','/api/dialogue/evidence':'POST','/api/dialogue/library-receipt':'POST','/api/dialogue/sources':'POST','/api/dialogue/source':'GET','/api/dialogue/design-import':'POST',
}));
export function permitted(path,method) {
  if(path.startsWith('/api/'))return methods.get(path)?.split(' ').includes(method)===true;
  return ['GET','HEAD'].includes(method) && (path==='/' || /^\/(?:design|assemblies|research|guide|studies|dist)\//.test(path) || /^\/[a-z][a-z0-9-]*\.(?:m?js|css|html)$/.test(path));
}

// Adapt trusted application code and markup only. Project JSON, uploaded sources and generated model data are opaque.
export function browserAsset(path,type,raw,id,draftScope,ai={}){
  if(path==='/design/model.js'||path==='/assemblies/atlas/saved.mjs'||!/(javascript|text\/html|text\/css)/i.test(type))return raw;
  let text=raw.toString('utf8');
  const base='/p/'+id;
  // Only first-party root route literals are scoped. External and relative URLs retain their original meanings.
  text=text.replace(/(["'`])(\/(?:(?:api|design|guide|dist|assemblies|research|studies)\/|\?))/g,(_,quote,route)=>quote+base+route);
  text=text.replaceAll('href="/"','href="'+base+'/"');
  text=text.replace(/(["'`])\/(foundation-support\.mjs|model-library\.mjs|studio-placement-index\.js|model\.mjs|natural-components\.mjs|component-card\.mjs|design-alignment\.mjs|foundation-quantities\.mjs)/g,(_,q,file)=>q+base+'/'+file);
  if(path==='/design/'||path==='/design/index.html'){
    text=text.replace(/<script[^>]*src="(?:project-files\.js|project-save\.mjs)"[^>]*><\/script>/g,'');
    text=text.replace('</head>','<link rel="stylesheet" href="/hosted/workspace.css"><script type="module" src="/hosted/workspace.js"></script></head>');
  }
  if(path==='/'||path==='/index.html')text=text.replace('</head>','<link rel="stylesheet" href="/hosted/workspace.css"><script type="module" src="/hosted/workspace.js"></script></head>');
  if(path==='/design/assistant.js'){
    const supported=new Set(['offline',...(ai.personal?['openai','anthropic']:[]),...(ai.operator?['managed']:[])]);
    text=text.replace(/<option value="(plan|managed|connected|openai|anthropic)">[^<]*<\/option>/g,(option,name)=>supported.has(name)?option:'')
      .replaceAll("'studio.reader'",JSON.stringify('studio.hosted.reader.'+draftScope))
      .replace("const chosen=localStorage.getItem("+JSON.stringify('studio.hosted.reader.'+draftScope)+");",
        'const choice=localStorage.getItem('+JSON.stringify('studio.hosted.reader.'+draftScope)+');const chosen='+JSON.stringify([...supported])+'.includes(choice)?choice:null;')
      .replace("reader.querySelector('[value=connected]').disabled=!j.connected;","")
      .replace('<option value="offline">Offline</option>','<option value="offline">Built-in project reader</option>')
      .replace('<option value="openai">OpenAI API key</option>','<option value="openai">My OpenAI connection</option>')
      .replace('<option value="anthropic">Claude API key</option>','<option value="anthropic">My Claude connection</option>')
      .replace(/setup\.href='[^']+#reader-modes';/, "setup.href='/storage/models';setup.textContent='AI connections';")
      .replace('<div class="reader-guidance"><small class="reader-info"></small>','<div class="reader-guidance"><small class="reader-info"></small>'+ (ai.personal?'<a href="/storage/models" target="_blank" rel="noopener">AI connections</a>':''))
      .replace("window.addEventListener(event,()=>probe());","window.addEventListener(event,()=>{nextProbe=0;probe('status',true);});")
      .replace('Offline reads your message and written brief. Choose a connected reader to interpret the drawing.','The built-in reader uses your message and written brief. Open Sheets to review and mark a PNG.')
      .replace('Reads this project on this computer.','Reads this private project.')
      .replace("codeInput.hidden=reader.value!=='managed'&&!ownKey;",'codeInput.hidden=!ownKey;connect.hidden=!ownKey;disconnect.hidden=!ownKey;')
      .replace("find('.research-toggle').hidden=!cloud;","find('.research-toggle').hidden=!cloud||reader.value==='managed';")
      .replace('const draftKey=\'studio.unsent.\'+StudioProject.id;', 'const draftKey='+JSON.stringify('studio.hosted.draft.'+draftScope+'.'+id)+';');
  }
  if(path==='/design/illustration/workspace.js')text=text.replace("return 'studio.sheet-view.'+StudioProject.id","return "+JSON.stringify('studio.hosted.view.'+draftScope+'.'+id));
  if(path==='/design/candidate-edit.mjs')text=text.replaceAll('Saved on this device.','Saved to your private project.');
  return Buffer.from(text);
}

export function diskSize(path){try{return statSync(path).size;}catch(error){if(error.code==='ENOENT')return 0;throw error;}}

const mib=1024*1024;
function sqliteSize(base){return diskSize(base)+diskSize(base+'-wal')+diskSize(base+'-shm');}
export function checkSpace(data,id,guest,bytes=0){
  const volume=statfsSync(data),free=volume.bavail*volume.bsize;
  const parent=join(data,'projects'),projectSize=sqliteSize(join(parent,id,'project.sqlite'))+sqliteSize(join(parent,id,'component-catalogue.sqlite'));
  if(projectSize+bytes>(guest?16:192)*mib)throw new Problem(507,guest?'This guest project is full. Keep it in an account to continue.':'This project has reached its storage allowance.');
  if(free<768*mib+bytes)throw new Problem(507,'Studio storage is low. Please try saving later.');
  let used=sqliteSize(join(data,'accounts.sqlite'))+sqliteSize(join(data,'assemblies.sqlite'))+sqliteSize(join(data,'library-dialogue.sqlite'));
  if(existsSync(parent))for(const entry of readdirSync(parent,{withFileTypes:true})){
    if(entry.isDirectory())used+=sqliteSize(join(parent,entry.name,'project.sqlite'))+sqliteSize(join(parent,entry.name,'component-catalogue.sqlite'));
  }
  const libraries=join(data,'account-libraries');
  if(existsSync(libraries))for(const entry of readdirSync(libraries,{withFileTypes:true}))
    if(entry.isDirectory())used+=sqliteSize(join(libraries,entry.name,'component-catalogue.sqlite'));
  if(used+bytes>3*1024*mib)throw new Problem(507,'Studio storage is full. Existing projects can still open.');
}
