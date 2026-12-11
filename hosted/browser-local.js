// Hosted projects saved to this browser use an account-scoped IndexedDB.
const root = document.querySelector('[data-local-projects]') || document.querySelector('body[data-browser-project]');
if (root) install(root).catch(error => {
  const status = document.querySelector('[data-browser-local-status]');
  if (status) status.textContent = error.message || 'Browser storage is unavailable.';
});

async function install(root) {
  const account = root.dataset.browserAccount;
  if (!account) throw Error('Sign in again to open this browser’s projects.');
  const database = new Promise((resolve, reject) => {
    const request = indexedDB.open('studio-local-projects-' + account, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('projects', {keyPath:'id'});
      request.result.createObjectStore('sessions', {keyPath:'id'});
    };
    request.onsuccess = () => {
      const db=request.result;
      db.onversionchange=()=>db.close();
      resolve(db);
    };
    request.onerror = () => reject(Error('This browser could not open local storage.'));
  });
  database.catch(()=>{});
  async function read(store, key) {
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store);
      const table = tx.objectStore(store);
      const request = key === undefined ? table.getAll() : table.get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function change(stores, work) {
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      let failure;
      const abort = message => { failure = Error(message); tx.abort(); };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure || tx.error || Error('Browser save did not finish.'));
      work(tx, abort);
    });
  }
  async function api(path, options) {
    const response = await fetch(path, {credentials:'same-origin', redirect:'error', cache:'no-store', ...options});
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw Error(detail.error || 'Studio could not open the temporary editor. Sign in and try again.');
    }
    return response;
  }
  function bindAction(button, status, action) {
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true;
      status.textContent = 'Working…';
      try { await action(); }
      catch (error) { status.textContent = error.message || 'Please try again.'; }
      finally { button.disabled = false; }
    });
  }
  function element(tag, content) {
    const node = document.createElement(tag);
    node.textContent = content;
    return node;
  }
  const project = root.dataset.browserProject;
  if (!project) {
    const {mountProjectDesk,openProjectPanel}=await import('/guide/projects-dashboard.mjs');
    const mount=root.querySelector('[data-project-desk]');
    const cloud=mount.dataset.cloudEnabled==='true',cloudRows=JSON.parse(mount.dataset.cloudRows),guestRow=JSON.parse(mount.dataset.guestRow);
    const create=root.querySelector('#desk-create'),importer=root.querySelector('#desk-import');
    let destination='local',replaceId;
    const desk=mountProjectDesk(root,{
      delivery:'hosted',
      create(place){destination=place;create.querySelector('[role=status]').textContent='';openProjectPanel('project-new',place==='cloud'?'New cloud project':'New browser project');},
      import(place){showImport(place);},
      footer:[{label:'Account & app',run:()=>openProjectPanel('project-settings')},...(mount.dataset.admin==='true'?[{label:'Administration',href:'/admin/accounts'}]:[]),{label:'User guide',href:'/guide/'}]
    });
    function showImport(place,row){
      destination=place;replaceId=row?.id;importer.reset();importer.querySelector('[role=status]').textContent='';
      importer.querySelector('button').textContent=row?'Update cloud project':'Open project file';
      openProjectPanel('project-import',row?'Update '+row.name:place==='cloud'?'Import to cloud':'Open project file in this browser');
    }
    async function openBrowser(entry,{name,model,file,destination='design'}={}){
      await database;
      const snapshot=entry?await read('projects',entry.id):null;
      if(entry&&(!snapshot||snapshot.version!==entry.version))throw Error('This browser copy changed. Reload Projects and open the latest version.');
      const bytes=file||snapshot?.blob;
      const headers={'Content-Type':bytes?'application/octet-stream':'application/json'};
      if(snapshot)headers['X-Studio-Project-Name']=encodeURIComponent(snapshot.name);
      const response=await api('/api/browser-projects/open',{method:'POST',headers,body:bytes||JSON.stringify({name,model})});
      const opened=await response.json(),id=opened.projectId;
      if(!/^[a-f0-9-]{36}$/i.test(id)||opened.href!=='/p/'+id+'/design/?mode=edit')throw Error('Invalid temporary editor address.');
      try{
        if(file){
          const names=new Set((await read('projects')).map(row=>row.name.toLocaleLowerCase()));
          const original=opened.name;
          let distinct=original,n=1;
          while(names.has(distinct.toLocaleLowerCase())){
            const suffix=n===1?' · imported copy':' · imported copy '+n;
            distinct=original.slice(0,100-suffix.length)+suffix;
            n++;
          }
          if(distinct!==original)await renameRemote({id,name:original},distinct).then(savedName=>{opened.name=savedName;});
        }
        await change(['sessions'],tx=>tx.objectStore('sessions').put({id,localId:entry?.id||crypto.randomUUID(),version:entry?.version||0,name:opened.name||name}));
      }catch(e){await api('/p/'+id+'/api/browser-projects/close',{method:'POST'}).catch(()=>{});throw e;}
      location.assign(destination==='estimate'?'/p/'+id+'/':opened.href);
    }
    async function upload(url,file){
      const result=await (await api(url,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file})).json();
      const target=new URL(result.url,location.origin);
      if(target.origin!==location.origin||!/^\/p\/[a-f0-9-]{36}\//i.test(target.pathname))throw Error('Invalid project address.');
      location.assign(target.href);
    }
    const browserCopy=async entry=>{
      const saved=await read('projects',entry.id);
      if(!saved?.blob)throw Error('This browser project is unavailable. Reopen Projects.');
      return saved.blob;
    };
    async function download(entry){
      const blob=await browserCopy(entry),link=document.createElement('a'),url=URL.createObjectURL(blob);
      link.download=(entry.name||'Project').replace(/[^\p{L}\p{N} ._-]+/gu,'_')+'.studio';link.href=url;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),60000);
    }
    async function renameRemote(row,name){
      const response=await api('/p/'+encodeURIComponent(row.id)+'/api/project-name',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({previous:row.name,name})
      });
      row.name=(await response.json()).name;
      return row.name;
    }
    const guestProjects=()=>guestRow?[{
      id:guestRow.id,name:guestRow.name,detail:'Temporary guest project',
      open:{label:'Design',href:'/p/'+guestRow.id+'/design/?mode=edit'},
      estimate:{label:'Estimate',href:'/p/'+guestRow.id+'/'},
      rename:async name=>{await renameRemote(guestRow,name);await loadLocal();},
      more:[{label:'Download project file',href:'/p/'+guestRow.id+'/api/storage/export',download:'Studio-project.studio'}]
    }]:[];
    async function loadLocal(){
      const entries=(await read('projects')).sort((a,b)=>b.updated-a.updated);
      desk.set('local',{available:true,rows:entries.map(entry=>({
        id:entry.id,name:entry.name,detail:'Saved '+new Date(entry.updated).toLocaleString(),
        open:{label:'Design',run:()=>openBrowser(entry)},
        estimate:{label:'Estimate',run:()=>openBrowser(entry,{destination:'estimate'})},
        rename:async name=>{
          await change(['projects'],(tx,abort)=>{
            const table=tx.objectStore('projects'), request=table.get(entry.id);
            request.onsuccess=()=>{
              const saved=request.result;
              if(!saved||saved.version!==entry.version)return abort('This browser copy changed. Reopen Projects and try again.');
              table.put({...saved,name,version:saved.version+1,updated:Date.now()});
            };
          });
          await loadLocal();
        },
        more:[{label:'Download project file',run:()=>download(entry)},...(cloud?[{label:'Save a cloud copy',run:async()=>upload('/api/storage/import',await browserCopy(entry))}]:[])]
      })).concat(guestProjects())});
    }
    const cloudProject=row=>{
      const base='/p/'+encodeURIComponent(row.id);
      return {id:row.id,name:row.name,open:{label:'Design',href:base+'/design/?mode=edit'},
        estimate:{label:'Estimate',href:base+'/'},
        rename:async name=>{await renameRemote(row,name);showCloud();},
        more:[{label:'Open viewer',href:base+'/design/'},{label:'Download project file',href:base+'/api/storage/export',download:row.name+'.studio'},
        {label:'Keep a browser copy',run:async()=>{
          const r=await api(base+'/api/storage/export');if(!/application\/octet-stream/i.test(r.headers.get('content-type')||''))throw Error('Studio could not export an editable file.');
          const blob=await r.blob();if(!blob.size)throw Error('The exported project was empty.');
          await change(['projects'],tx=>tx.objectStore('projects').add({id:crypto.randomUUID(),name:row.name,version:1,updated:Date.now(),blob}));
          await loadLocal();await desk.choose('local');desk.message('Saved an independent browser copy of '+row.name+'.');
        }},{label:'Update from project file',run:()=>showImport('cloud',row)}]};
    };
    function showCloud(){
      desk.set('cloud',cloud?{available:true,rows:cloudRows.map(cloudProject)}:{available:false,rows:[],hint:'Cloud projects are shared between your signed-in Studio and paired computers.',empty:mount.dataset.guest==='true'?'Sign in to view your cloud projects.':'Cloud storage is off for this account.',action:mount.dataset.guest==='true'?{label:'Sign in',href:'/login'}:{label:'Storage settings',href:'/storage'}});
    }
    showCloud();
    function submit(form,handler){
      form.addEventListener('submit',async event=>{
        event.preventDefault();const button=form.querySelector('button[type=submit]'),status=form.querySelector('[role=status]');
        if(button.disabled)return;button.disabled=true;status.textContent='Opening project…';
        try{await handler();}catch(e){status.textContent=e.message||'Studio could not open the project.';}finally{button.disabled=false;}
      });
    }
    submit(create,async()=>{
      if(destination==='cloud'){
        create.action='/projects';create.method='post';HTMLFormElement.prototype.submit.call(create);return;
      }
      await openBrowser(null,{name:create.elements.name.value.trim(),model:create.elements.model.value});
    });
    submit(importer,async()=>{
      const {projectUpload}=await import('/hosted/project-import.mjs');
      const file=await projectUpload(importer.elements.project.files[0]);
      if(destination==='cloud')await upload(replaceId?'/p/'+encodeURIComponent(replaceId)+'/api/storage/update':'/api/storage/import',file);
      else await openBrowser(null,{file});
    });
    try{await loadLocal();}
    catch(error){
      desk.set('local',{available:false,rows:guestProjects(),hint:'This browser could not save local copies. You can still download an editable project file.',
        empty:error.message||'Local storage is unavailable in this browser.'});
    }
    window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
    return;
  }
  const bar = document.querySelector('[data-browser-local-bar]');
  if (!bar) return;
  const status = bar.querySelector('[data-browser-local-status]');
  const binding = await read('sessions',project);
  if (!binding) { status.textContent = 'Open the saved copy from this browser’s Project Dashboard.'; return; }
  const save = bar.querySelector('button');
  save.disabled = false;
  bindAction(save,status,async () => {
    const revision = binding.version;
    const response = await api('/p/'+project+'/api/browser-projects/export');
    if (!/^application\/octet-stream\b/i.test(response.headers.get('content-type') || '')) throw Error('Studio could not export an editable project.');
    const blob = await response.blob();
    if (!blob.size) throw Error('The exported project was empty.');
    const updated = Date.now();
    await change(['projects','sessions'], (tx,abort) => {
      const table = tx.objectStore('projects');
      const current = table.get(binding.localId);
      current.onsuccess = () => {
        if ((current.result?.version || 0) !== revision) return abort('Another tab saved a newer local copy. Your editor remains open. Download its editable file before reopening the latest copy.');
        const version = revision + 1;
        table.put({id:binding.localId,name:binding.name,version,updated,blob});
        tx.objectStore('sessions').put({...binding,version});
      };
    });
    binding.version += 1;
    status.textContent = 'Saved to this browser. Closing temporary editor…';
    try { await api('/p/'+project+'/api/browser-projects/close',{method:'POST'}); }
    catch { status.textContent = 'Saved to this browser. The temporary editor will expire automatically. Return to the Project Dashboard to reopen your copy.'; return; }
    await change(['sessions'],tx => tx.objectStore('sessions').delete(project));
    try{
      const active=sessionStorage.getItem('studio.active-hosted-project');
      if(active==='/p/'+project+'/'||active==='/p/'+project)sessionStorage.removeItem('studio.active-hosted-project');
    }catch{}
    location.assign('/projects');
  });
}
