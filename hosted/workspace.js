// A return from browser history must revalidate the session before showing a private document.
window.addEventListener('pageshow', event => { if(event.persisted)location.reload(); });
for(const importer of document.querySelectorAll('[data-storage-upload]'))importer.addEventListener('submit',async event=>{
  event.preventDefault();
  const file=importer.elements.project.files[0],button=importer.querySelector('button'),status=importer.querySelector('[role="status"]');
  if(!file||button.disabled)return;
  button.disabled=true;status.textContent='Opening project…';
  try{
    const {projectUpload}=await import('/hosted/project-import.mjs');
    const body=await projectUpload(file);
    const response=await fetch(importer.dataset.storageUpload,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body});
    const result=await response.json();
    if(!response.ok)throw Error(result.error);
    location.assign(result.url);
  }catch(error){status.textContent=error.message||'Studio could not open this file.';button.disabled=false;}
});
const url = new URL(location.href);
const project = url.pathname.match(/^\/p\/([a-f0-9-]{36})\//)?.[1];
if(project){
  // Some deep links are returned as canonical paths by the native domain model.
  document.addEventListener('click',event=>{
    const a=event.target.closest?.('a[href]');
    if(!a)return;
    const target=new URL(a.href,location.href);
    if(target.origin===location.origin && (/^\/(design|assemblies|guide|research)\//.test(target.pathname)||target.pathname==='/'&&target.search)){
      target.pathname='/p/'+project+target.pathname;a.href=target.href;
    }
  },true);
}
