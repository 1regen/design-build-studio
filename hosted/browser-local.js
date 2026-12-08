// Hosted projects saved to this browser use an account-scoped IndexedDB.
const root = document.querySelector('[data-local-projects]') || document.querySelector('body[data-browser-project]');
if (root) install(root).catch(error => {
  const status = document.querySelector('[data-browser-local-status]');
  if (status) status.textContent = error.message || 'Browser storage is unavailable.';
});

async function install(root) {
  const account = root.dataset.browserAccount;
  if (!account) throw Error('Sign in again to open this browser’s projects.');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('studio-local-projects-' + account, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('projects', {keyPath:'id'});
      request.result.createObjectStore('sessions', {keyPath:'id'});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('This browser could not open local storage.'));
  });
  db.onversionchange = () => db.close();
  function read(store, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store);
      const table = tx.objectStore(store);
      const request = key === undefined ? table.getAll() : table.get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  function change(stores, work) {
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
    const list = root.querySelector('[data-browser-local-list]');
    const status = root.querySelector('[data-browser-local-status]');
    const rows = (await read('projects')).sort((a,b) => b.updated - a.updated);
    async function open(entry, file) {
      const name = entry ? entry.name : root.querySelector('[name="browser-project-name"]').value.trim() || 'Untitled design';
      const model = root.querySelector('[name="browser-project-model"]').value;
      const buffer = entry ? (await read('projects', entry.id)) : null;
      if (entry && (!buffer || buffer.version !== entry.version)) throw Error('This browser copy changed. Reload the Dashboard to open its latest version.');
      const bytes = file || buffer?.blob;
      const result = await api('/api/browser-projects/open', {method:'POST',
        headers:{'Content-Type':bytes?'application/octet-stream':'application/json'},
        body:bytes || JSON.stringify({name,model})});
      const {projectId,href,name:openedName} = await result.json();
      if (!/^[a-f0-9-]{36}$/i.test(projectId) || href !== '/p/'+projectId+'/design/?mode=edit') throw Error('Studio returned an invalid project address.');
      try {
        await change(['sessions'], tx => tx.objectStore('sessions').put({id:projectId,localId:entry?.id || crypto.randomUUID(),version:entry?.version || 0,name:openedName||name}));
      } catch (error) {
        await api('/p/'+projectId+'/api/browser-projects/close',{method:'POST'}).catch(() => {});
        throw error;
      }
      location.assign(href);
    }
    bindAction(root.querySelector('[data-browser-local-new]'),status,() => open(null));
    const picker=root.querySelector('[data-browser-local-file]'),importButton=root.querySelector('[data-browser-local-import]');
    picker.addEventListener('change',()=>{importButton.disabled=!picker.files.length;});
    bindAction(importButton,status,()=>{
      const [file]=picker.files;
      if(!file||!file.size)throw Error('Choose a Studio project file.');
      if(file.size>4*1024*1024)throw Error('Choose a smaller editable file or open it in Windows Studio.');
      return open(null,file);
    });
    if (!rows.length) list.append(element('p','No projects saved in this browser yet.'));
    for (const row of rows) {
      const item = element('article','');
      const title = element('h3',row.name);
      const date = element('p','Saved ' + new Date(row.updated).toLocaleString());
      const button = element('button','Open local copy');
      button.type = 'button';
      bindAction(button,status,() => open(row));
      item.append(title,date,button);
      list.append(item);
    }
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
    location.assign('/projects');
  });
}
