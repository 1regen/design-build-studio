// A return from browser history must revalidate the session before showing a private document.
window.addEventListener('pageshow', event => { if(event.persisted)location.reload(); });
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
