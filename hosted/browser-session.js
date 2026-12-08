// The account's explicitly saved project files live in one IndexedDB vault per account.
(()=>{
  const signedOut=Boolean(document.currentScript?.hasAttribute('data-signed-out'));
  const account=document.currentScript?.dataset.account;
  const boundary='studio.session-ended';
  const savedVault=/^studio-local-projects-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('studio-authentication'):null;
  function clearTab(){try{sessionStorage.clear();}catch{}}
  function leavePrivatePage(){
    clearTab();
    if(location.pathname!=='/login')location.replace('/login');
  }
  if(signedOut){
    clearTab();
    try{localStorage.clear();localStorage.setItem(boundary,Date.now().toString());}catch{}
    channel?.postMessage('signed-out');
    if(globalThis.indexedDB?.databases)indexedDB.databases().then(databases=>{
      for(const {name} of databases)if(name&&!savedVault.test(name))indexedDB.deleteDatabase(name);
    }).catch(()=>{});
    if(globalThis.caches)caches.keys().then(keys=>Promise.all(keys.map(key=>caches.delete(key)))).catch(()=>{});
    return;
  }
  if(account){
    try{
      const previous=sessionStorage.getItem('studio.tab-account')||localStorage.getItem('studio.last-account');
      if(previous&&previous!==account){
        clearTab();localStorage.clear();
        localStorage.setItem(boundary,Date.now().toString());channel?.postMessage('signed-out');
      }
      sessionStorage.setItem('studio.tab-account',account);localStorage.setItem('studio.last-account',account);
    }catch{}
  }
  channel?.addEventListener('message',ev=>{if(ev.data==='signed-out')leavePrivatePage();});
  addEventListener('storage',ev=>{if(ev.key===boundary)leavePrivatePage();});
  // Revalidate the session before a previously displayed private page is restored.
  addEventListener('pageshow',ev=>{if(ev.persisted)location.reload();});
})();
