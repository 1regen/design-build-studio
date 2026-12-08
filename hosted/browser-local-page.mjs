const script = '<script src="/hosted/browser-local.js" defer></script>';
const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));

export function browserLocalDashboard(html, account) {
  if (!account || !html.includes('</main>')) return html;
  const section = '<section data-local-projects data-browser-account="'+escape(account)+'" aria-labelledby="browser-project-heading">' +
    '<h2 id="browser-project-heading">Projects in this browser</h2>' +
    '<p>Your editable copy stays in this browser profile. Opening it starts a temporary online editor. Use Save to this browser and close when you finish. Clearing site data removes these copies.</p>' +
    '<div data-browser-local-list></div><details><summary>Open an editable Studio file</summary>' +
    '<label>Studio project file<input type="file" accept=".studio" data-browser-local-file></label>' +
    '<button type="button" data-browser-local-import disabled>Open local file</button></details>' +
    '<details><summary>New local project</summary>' +
    '<label>Local project name<input name="browser-project-name" maxlength="100" placeholder="Untitled design"></label>' +
    '<label>Start with<select name="browser-project-model"><option value="custom">Blank project</option><option value="shed">Shed example and estimate</option></select></label>' +
    '<button type="button" data-browser-local-new>Open temporary editor</button></details>' +
    '<p role="status" data-browser-local-status></p></section>';
  return html.replace('</main>',section+script+'</main>');
}

export function browserLocalEditor(html, account, projectId) {
  if (!account || !/^[a-f0-9-]{36}$/i.test(projectId)) return html;
  const banner = '<aside class="hosted-guest" aria-label="Browser-local project" data-browser-local-bar>' +
    '<span>Temporary online editor</span><button type="button" disabled>Save to this browser and close</button>' +
    ' <a href="/p/'+projectId+'/api/browser-projects/export" download>Download editable file</a>' +
    ' <span role="status" data-browser-local-status></span></aside>';
  return html.replace(/<body\b([^>]*)>/i, '<body$1 data-browser-account="'+escape(account)+'" data-browser-project="'+projectId+'">'+banner)
    .replace('</body>',script+'</body>');
}
