const esc = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const page = (title,body,module="dashboard") => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+' · Design &amp; Build Studio</title><link rel="stylesheet" href="/hosted/home.css"></head><body data-studio-module="'+module+'"><main><header><span>Design &amp; Build Studio</span></header>'+body+'</main></body></html>';
export function landing(download){
  return page('Open Studio','<h1>Design &amp; Build Studio</h1><p>Explore a building, edit its parts and plan the cost.</p><form action="/guest" method="post"><label>Start with<select name="model"><option value="shed">Shed example and estimate</option><option value="custom">Blank project</option></select></label><button>Open Studio</button></form><p>Your guest project is private to this browser for seven days. Cloud storage is required to keep it online.</p><nav><a href="/login">Sign in</a><a href="/register">Create an account</a>'+(download?'<a href="/download/windows">Download Studio for Windows</a>':'')+'</nav>','home');
}
export function guestBanner(until){
  const end=new Date(until).toISOString().slice(0,16).replace('T',' ');
  return '<aside class="hosted-guest" aria-label="Guest project"><span>Guest project · expires '+end+' UTC</span> <a href="/register">Keep this project</a></aside>';
}
export function guestProjects(row,until){
  return page('Your guest project','<h1>Your guest project</h1>'+guestBanner(until)+'<p>Use this browser to return. Clearing its cookies removes your guest access.</p><article><h2>'+esc(row.name)+'</h2><nav><a class="action" href="/p/'+row.id+'/design/?mode=edit">Open design</a><a href="/p/'+row.id+'/">Budget</a><a href="/p/'+row.id+'/design/">Viewer</a><a href="/p/'+row.id+'/api/storage/export">Download editable file</a></nav></article>');
}
export function signIn(register=false,error='',guest=false,separate=false,setup=false){
  if(setup)return firstAdminSignIn(register,error);
  if(guest){
    const action=(register?'/register':'/login')+(separate?'?separate=1':'');
    const title=register?'Keep your project':separate?'Sign in separately':'Sign in and keep your project';
    return page(title,'<h1>'+title+'</h1><p>'+(separate?'Your guest work will stay in this browser until its expiry.':'An account with cloud storage can keep this drawing, budget and address. Without cloud storage, your guest work stays in this browser until it expires.')+'</p>'+(error?'<p role="alert">'+esc(error)+'</p>':'')+'<form action="'+action+'" method="post"><label>Email<input type="email" name="email" autocomplete="username" required></label><label>Password<input type="password" name="password" autocomplete="'+(register?'new-password':'current-password')+'" '+(register?'minlength="12" ':'')+'required></label>'+(register?'<label>Cloud storage invitation (optional)<input name="invite" autocomplete="off"></label>':'')+'<button>'+(register?'Create account':title)+'</button></form><nav><a href="'+(register?'/login':'/register')+'">'+(register?'Use an existing account':'Create an account')+'</a><a href="/guest-project">Return to guest project</a>'+(!register&&!separate?'<a href="/login?separate=1">Sign in without moving this project</a>':'')+'</nav>','home');
  }
  return page(register?'Create your account':'Sign in','<h1>'+(register?'Create your account':'Sign in')+'</h1>'+(error?'<p role="alert">'+esc(error)+'</p>':'')+'<form method="post" action="'+(register?'/register':'/login')+'"><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="'+(register?'new-password':'current-password')+'" '+(register?'minlength="12" ':'')+'required></label>'+(register?'<label>Cloud storage invitation (optional)<input name="invite" autocomplete="off"></label>':'')+'<button>'+(register?'Create account':'Sign in')+'</button></form><p><a href="'+(register?'/login':'/register')+'">'+(register?'Sign in to an existing account':'Create an account')+'</a></p>','home');
}
export function projects(rows,hasDownload,roles={cloud:true},guestRow=null){
  const panel=(id,title,body)=>'<dialog id="'+id+'" data-desk-panel aria-labelledby="'+id+'-heading"><header><h2 id="'+id+'-heading">'+title+'</h2><button type="button" data-close>Close</button></header>'+body+'</dialog>';
  const create=panel('project-new','New project','<form id="desk-create"><label>Project name<input name="name" maxlength="100" required></label><label>Start with<select name="model"><option value="custom">Blank project</option><option value="shed">Shed example and estimate</option></select></label><button type="submit">Create project</button><p role="status"></p></form>');
  const importer=panel('project-import','Open project file','<form id="desk-import"><label>Studio project file<input type="file" name="project" accept=".studio" required></label><button type="submit">Open project file</button><p role="status"></p></form>');
  const account=panel('project-settings','Workspace settings','<nav>'+(roles.guest?'<a href="/login">Sign in to Studio</a>':'<a href="/storage">Storage settings</a> <a href="/storage/models">AI connections</a>')+(roles.admin?' <a href="/admin/accounts">Administration</a>':'')+(hasDownload?' <a href="/download/windows">Download Windows Studio</a>':'')+'</nav>'+(roles.guest?'':'<form action="/logout" method="post"><button type="submit">Sign out</button></form>'));
  const desk='<div data-project-desk data-cloud-enabled="'+Boolean(roles.cloud)+'" data-admin="'+Boolean(roles.admin)+'" data-guest="'+Boolean(roles.guest)+'" data-cloud-rows="'+esc(JSON.stringify(rows.map(({id,name})=>({id,name}))))+
    '" data-guest-row="'+esc(JSON.stringify(guestRow?{id:guestRow.id,name:guestRow.name}:null))+'"></div>';
  return page('Projects',desk+create+importer+account+'<p data-browser-local-status role="status"></p>')
    .replace('<main><header><span>Design &amp; Build Studio</span></header>','<main class="projects-desk">')
    .replace('</head>','<link rel="stylesheet" href="/guide/projects-dashboard.css"></head>');
}
export function storagePage(roles,hasGuest,ai={},devices={}){
  return page('Storage settings','<h1>Storage settings</h1><p>'+(roles.cloud?'Cloud storage is enabled.':'Cloud storage is off. You can use a temporary guest project.')+'</p>'+
    (roles.cloud?(hasGuest?'<form method="post" action="/storage/claim"><button>Keep this guest project</button></form>':''):
    '<form method="post" action="/storage/redeem"><label>Cloud storage invitation<input name="invite" autocomplete="off" required></label><button>Use invitation</button></form>')+
    (roles.cloud?'<section><h2>Connect Windows Studio</h2><p>Get a code here. Enter it in the Windows Project Dashboard under Cloud storage. Pairing alone leaves your projects on this device until you choose to sync.</p>'+
      '<form method="post" action="/storage/device"><button name="action" value="issue">Get a Windows connection code</button></form>'+
      (devices.pairing?'<p>One-time code, valid for ten minutes <code>'+esc(devices.pairing.code)+'</code></p>':'')+
      (devices.list||[]).map(device=>'<form method="post" action="/storage/device"><input type="hidden" name="id" value="'+esc(device.id)+'"><span>'+esc(device.label)+'</span> <button name="action" value="revoke">Disconnect device</button></form>').join('')+'</section>':'')+
    (ai.operator?'<section id="windows-studio-ai"><h2>Studio AI on Windows</h2><p>Generate a code, then open the Windows Project Dashboard and connect Studio AI. This connection only authorizes Designer Chat.</p>'+
      '<form method="post" action="/storage/device"><button name="action" value="issue-designer">Get a Windows AI connection code</button></form>'+
      (devices.designerPairing?'<p>One-time AI code, valid for ten minutes <code>'+esc(devices.designerPairing.code)+'</code></p>':'')+
      (devices.designerList||[]).map(device=>'<form method="post" action="/storage/device"><input type="hidden" name="id" value="'+esc(device.id)+'"><span>'+esc(device.label)+'</span> <button name="action" value="revoke-designer">Disconnect AI device</button></form>').join('')+'</section>':'')+
    (roles.admin?'<section id="windows-publishing"><h2>Publish from Windows</h2><p>Use a one-time code to authorize publishing shared library entries from this Windows Studio.</p>'+
      '<form method="post" action="/storage/device"><button name="action" value="issue-publication">Get a Windows publishing code</button></form>'+
      (devices.publicationPairing?'<p>One-time publishing code, valid for ten minutes <code>'+esc(devices.publicationPairing.code)+'</code></p>':'')+
      (devices.publicationList||[]).map(device=>'<form method="post" action="/storage/device"><input type="hidden" name="id" value="'+esc(device.id)+'"><span>'+esc(device.label)+'</span> <button name="action" value="revoke-publication">Disconnect publishing device</button></form>').join('')+'</section>':'')+
    (ai.available?'<section><h2>Designer connections</h2><p>Connect your own provider, or check whether Studio AI is available for your account.</p><a href="/storage/models">AI connections</a></section>':'')+
    (roles.admin?'':'<details><summary>First administrator invitation</summary><form method="post" action="/storage/admin-activation"><label>Administrator activation code<input name="invite" type="password" autocomplete="off" required></label><button>Activate administrator invitation</button></form></details>')+'<nav><a href="/projects">Your Projects</a>'+(roles.admin?'<a href="/admin/accounts">Manage accounts</a>':'')+'</nav>');
}
function administrationNav(active){
  const tabs=[['accounts','Accounts','/admin/accounts'],['ai','Studio AI','/admin/ai'],['libraries','Published libraries','/admin/libraries']];
  return '<nav aria-label="Administration">'+tabs.map(([id,label,href])=>'<a href="'+href+'"'+(active===id?' aria-current="page"':'')+'>'+label+'</a>').join('')+'</nav>';
}
export function adminLibrariesPage(){
  return page('Published libraries','<h1>Published libraries</h1>'+administrationNav('libraries')+
    '<p>Published entries and illustrations appear in the shared Studio libraries. Review the material before publishing.</p>'+
    '<nav><a href="/components/?publish=1">Publish components</a><a href="/assemblies/atlas/?publish=1">Publish assemblies</a><a href="/storage#windows-publishing">Publish from Windows</a></nav>');
}
export function adminPage(rows,code){
  return page('Manage accounts','<h1>Manage accounts</h1>'+administrationNav('accounts')+(code?'<p>One-time code, valid for seven days <code>'+esc(code)+'</code></p>':'')+
    '<form method="post" action="/admin/accounts"><button name="action" value="invite">Create cloud storage invitation</button></form><form method="post" action="/admin/accounts"><label>Email for new account<input type="email" name="email" required></label><label><input type="checkbox" name="cloud" value="yes">Enable cloud storage</label><button name="action" value="add">Add account</button></form>'+
    rows.map(row=>'<article><h2>'+esc(row.login)+'</h2><p>'+(row.cloud?'Cloud storage enabled':'Cloud storage off')+(row.admin?' · Administrator':'')+(row.pending?' · Pending activation':'')+(row.disabled?' · Disabled':'')+
      '</p><form method="post" action="/admin/accounts"><input name="target" type="hidden" value="'+esc(row.id)+'"><button name="action" value="'+(row.cloud?'revoke">Revoke cloud storage':'grant">Grant cloud storage')+
      '</button><button name="action" value="'+(row.disabled?'enable">Enable account':'disable">Disable account')+'</button>'+
      '<button name="action" value="'+(row.operator?'operator-off">Turn off Studio AI access':'operator-on">Allow Studio AI')+'</button></form>'+
      (row.admin?'':'<details><summary>Remove account sign-in</summary><p>Ends access, disconnects the account, and retains its saved projects and libraries privately.</p><form method="post" action="/admin/accounts">'+
      '<input name="target" type="hidden" value="'+esc(row.id)+'"><label>Type this account’s email<input type="email" name="confirmation" required></label>'+
      '<button name="action" value="remove">Remove sign-in and retain work</button></form></details>')+'</article>').join('')+
    '<nav><a href="/storage">Storage settings</a></nav>');
}
export function modelSettingsPage(models,status,error='',managed=null,admin=false){
  return page('AI connections','<h1>AI connections</h1><p>Connect an API key to use your own provider in Studio Chat. Your provider bills your account. Test connection sends one short message without project data.</p>'+
    (status?'<p role="status">'+esc(status)+'</p>':'')+(error?'<p role="alert">'+esc(error)+'</p>':'')+
    (managed?'<section><h2>Studio AI</h2><p>'+esc(managed.status)+'</p><p><a href="/storage#windows-studio-ai">Connect Studio AI on Windows</a></p></section>':'')+
    (admin?'<p><a href="/admin/ai">Configure Studio AI</a></p>':'')+
    ['OpenAI','Claude'].map((name,index)=>{
      const route=index?'anthropic':'openai',model=models[index];
      return '<section><h2>'+name+'</h2><p>'+esc(model.status)+'</p><form method="post" action="/storage/models">'+
        '<input name="route" type="hidden" value="'+route+'"><label>'+name+' API key<input type="password" name="code" autocomplete="off" required></label>'+
        '<label>Model ID<input type="text" name="model" maxlength="128" value="'+esc(model.model||'')+'"></label><button name="action" value="connect">Connect '+name+'</button></form>'+
        (model.available?'<form method="post" action="/storage/models"><input name="route" type="hidden" value="'+route+'">'+
          '<button name="action" value="test">Test connection</button><button name="action" value="disconnect">Disconnect '+name+'</button></form>':'')+'</section>';
    }).join('')+'<nav><a href="/storage">Storage settings</a></nav>');
}
export function failure(message){return page('Studio', '<h1>Studio</h1><p role="alert">'+esc(message)+'</p><nav><a href="/">Open Studio</a><a href="/login">Sign in</a></nav>');}

export function firstAdminPage(status,message=''){
  const title='Studio administrator setup';
  let body;
  if(status==='link'){
    body='<p role="status" data-first-admin-proof>Open the private setup link on this device.</p>';
  }else if(status==='sign-in'){
    body='<p>Sign in with the Studio account designated for this invitation.</p><p><a class="action" href="/login?setup=administrator">Sign in</a></p><p><a href="/register?setup=administrator">Create my Studio account</a></p>';
  }else if(status==='active'){
    body='<p>This account is already an administrator.</p><p><a class="action" href="/admin/accounts">Manage accounts</a></p>';
  }else if(status==='confirm'){
    body='<p>You are signed in to the account designated for this invitation.</p><form action="/setup/administrator/activate" method="post"><input type="hidden" name="confirm" value="activate"><button>Activate administrator</button></form>';
  }else if(status==='switch'){
    body='<p>'+esc(message)+'</p><form action="/logout" method="post"><input type="hidden" name="continueSetup" value="yes"><button>Sign out and switch account</button></form>';
  }else{
    body='<p role="status">'+esc(message)+'</p>';
  }
  return page(title,'<h1>'+title+'</h1>'+body+'<script src="/hosted/first-admin.js" defer></script>','home');
}

function firstAdminSignIn(register,error){
  const title=register?'Create your Studio account':'Sign in to Studio';
  const action=register?'/register':'/login';
  const alternate=register?'/login':'/register';
  return page(title,'<h1>'+title+'</h1><p>Use the email designated for this administrator setup.</p>'+
    (error?'<p role="alert">'+esc(error)+'</p>':'')+'<form action="'+action+'?setup=administrator" method="post">'+
    '<label>Email<input name="email" type="email" autocomplete="username" required></label>'+
    '<label>Password<input name="password" type="password" autocomplete="'+(register?'new-password':'current-password')+'" '+(register?'minlength="12" ':'')+'required></label>'+
    '<button>'+ (register?'Create account':'Sign in')+'</button></form>'+
    '<p><a href="'+alternate+'?setup=administrator">'+ (register?'Sign in to an existing account':'Create an account')+'</a></p>','home');
}

export function operatorModelsPage(config,status,error=''){
  const label=config.route==='anthropic'?'Claude':'OpenAI';
  return page('Studio AI provider','<h1>Studio AI provider</h1>'+administrationNav('ai')+
    '<p>Approved Studio accounts use this connection. Connecting it sends one short test message without project data. The Studio provider account pays for requests.</p>'+
    (config.enabled?'<p>Connected via '+esc(label)+' ('+esc(config.model)+').</p>':'<p>Connect a provider to bring Studio AI online for approved accounts.</p>')+
    (status?'<p role="status">'+esc(status)+'</p>':'')+(error?'<p role="alert">'+esc(error)+'</p>':'')+
    (config.editable?'<form method="post" action="/admin/ai"><label>Provider<select name="route"><option value="openai">OpenAI</option><option value="anthropic">Claude</option></select></label>'+
      '<label>Studio provider API key<input type="password" name="code" autocomplete="off" required></label>'+
      '<label>Model ID (optional)<input name="model" maxlength="128"></label><button name="action" value="connect">Connect and test Studio AI</button></form>'+
      (config.enabled?'<form method="post" action="/admin/ai"><button name="action" value="test">Test Studio AI</button>'+
        (config.source==='studio'?'<button name="action" value="disconnect">Disconnect Studio AI</button>':'')+'</form>':''):
      '<p>Encrypted provider storage is unavailable. Contact the Studio operator.</p>')+
    '<nav><a href="/admin/accounts">Manage accounts</a><a href="/storage/models">Personal AI connections</a></nav>');
}
