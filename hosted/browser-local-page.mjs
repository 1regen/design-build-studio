const script = '<script src="/hosted/browser-local.js" defer></script>';
const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));

export function browserLocalDashboard(html, account) {
  if (!account || !html.includes('data-project-desk')) return html;
  return html.replace('<main class="projects-desk">','<main class="projects-desk" data-local-projects data-browser-account="'+escape(account)+'">').replace('</main>',script+'</main>');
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
