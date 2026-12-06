import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {Problem} from './accounts.mjs';

export function publicRuntime(root) {
  // These three independent markers distinguish the curated example from the private Shed release.
  for(const [path,sha] of Object.entries({
    'budget/seed.json':'2b16d80759ed170ec03922e9565fe01e643c4293e97cb7aa858095b37099cccc',
    'studio/assembly-atlas/inventory.json':'de8d254f152a891c10c9a656bd741fcef2e6a36e455af9d472668414c5ff6860',
    'studio/assembly-atlas/catalogue.json':'85b97b8adf94766366e8177cfd0b4e53fdd85d291eaf73572b45a958d6d1689e'
  })){
    if(createHash('sha256').update(readFileSync(join(root,path))).digest('hex')!==sha)throw Error('Unrecognized public content: '+path);
  }
}
export function projectServices(root,data) {
  const active=new Map(),limit=4;
  function start(project) {
    const folder=join(data,'projects',project.id);
    const env={NODE_ENV:'production',SHED_BUDGET_PORT:'0',STUDIO_PROJECT_DIR:folder,
      STUDIO_PROJECT_ID:project.model==='shed'?'shed':project.id, STUDIO_PROJECT_NAME:project.name,
      STUDIO_WORKSPACE_ID:project.id,STUDIO_WORKSPACE_NAME:project.name,STUDIO_HUB_PORT:'1'};
    if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
    const child=fork(new URL('./child.mjs',import.meta.url),[join(root,'budget/server.mjs')],{cwd:root,env,silent:true,windowsHide:true,execArgv:[]});
    const service={child,users:0,touched:Date.now(),ready:null};
    service.ready=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(new Problem(503,'Project startup timed out.'));},45000);
      let banner='';
      child.stdout.on('data',chunk=>{
        banner=(banner+chunk).slice(-512);
        const match=banner.match(/Budget workspace: http:\/\/127\.0\.0\.1:(\d+)\/\s/);
        if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);}
      });
      child.stderr.resume();
      const stop=()=>{clearTimeout(timer);if(active.get(project.id)===service)active.delete(project.id);reject(new Problem(503,'Project service unavailable.'));};
      child.once('exit',stop);child.once('error',stop);
    });
    active.set(project.id,service);return service;
  }
  function retire(id,service){active.delete(id);service.child.kill();}
  const cleanup=setInterval(()=>{for(const [id,s] of active)if(!s.users&&Date.now()-s.touched>180000)retire(id,s);},30000);cleanup.unref();
  return {
    async use(project,run){
      let svc=active.get(project.id);
      if(!svc){
        if(active.size>=limit){
          const idle=[...active].filter(([,s])=>!s.users&&Date.now()-s.touched>10000).sort((a,b)=>a[1].touched-b[1].touched)[0];
          if(!idle)throw new Problem(503,'Studio is busy. Try opening the project again shortly.');
          retire(...idle);
        }
        svc=start(project);
      }
      svc.users++;
      try{return await run(await svc.ready);}finally{svc.users--;svc.touched=Date.now();}
    },
    close(){clearInterval(cleanup);for(const [id,s] of active)retire(id,s);}
  };
}

const methods=new Map(Object.entries({
  '/api/project':'GET','/api/project-revisions':'GET','/api/budget':'GET PUT','/api/line':'GET',
  '/api/design':'GET','/api/design-edit':'GET POST','/api/design-budget':'GET POST','/api/design-library':'GET POST',
  '/api/foundation':'GET PUT','/api/foundation-measurements':'GET','/api/dialogue':'GET','/api/dialogue/turn':'POST',
  '/api/dialogue/dome-study':'GET POST','/api/dialogue/drawing-links':'GET POST','/api/dialogue/sketches':'GET POST',
  '/api/dialogue/evidence':'POST','/api/dialogue/sources':'POST','/api/dialogue/source':'GET','/api/dialogue/design-import':'POST',
}));
export function permitted(path,method) {
  if(path.startsWith('/api/'))return methods.get(path)?.split(' ').includes(method)===true;
  return ['GET','HEAD'].includes(method) && (path==='/' || /^\/(?:design|assemblies|research|guide|studies|dist)\//.test(path) || /^\/[a-z][a-z0-9-]*\.(?:m?js|css|html)$/.test(path));
}

// Adapt trusted application code and markup only. Project JSON, uploaded sources and generated model data are opaque.
export function browserAsset(path,type,raw,id,draftScope){
  if(path==='/design/model.js'||!/(javascript|text\/html|text\/css)/i.test(type))return raw;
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
    text=text.replace(/<option value="(?:plan|managed|connected)">[^<]*<\/option>/g,'')
      .replace("const chosen=localStorage.getItem('studio.reader');","const chosen='offline';")
      .replace("reader.querySelector('[value=connected]').disabled=!j.connected;","")
      .replace('<option value="offline">Offline</option>','<option value="offline">Built-in project reader</option>')
      .replace('Offline reads your message and written brief. Choose a connected reader to interpret the drawing.','The built-in reader uses your message and written brief. Open Sheets to review and mark a PNG.')
      .replace('Reads this project on this computer.','Reads this private project.')
      .replace('const draftKey=\'studio.unsent.\'+StudioProject.id;', 'const draftKey='+JSON.stringify('studio.hosted.draft.'+draftScope+'.'+id)+';');
  }
  if(path==='/design/illustration/workspace.js')text=text.replace("return 'studio.sheet-view.'+StudioProject.id","return "+JSON.stringify('studio.hosted.view.'+draftScope+'.'+id));
  if(path==='/design/candidate-edit.mjs')text=text.replaceAll('Saved on this device.','Saved to your private project.');
  return Buffer.from(text);
}

export function diskSize(path){try{return statSync(path).size;}catch(error){if(error.code==='ENOENT')return 0;throw error;}}
