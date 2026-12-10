(() => {
  const pending=document.querySelector('[data-first-admin-proof]');
  if(!location.hash)return;
  const proof=location.hash.slice(1);
  history.replaceState(null,'',location.pathname);
  if(!pending)return;
  if(!/^[A-Za-z0-9_-]{43}$/.test(proof)){
    pending.textContent='This private setup link is invalid or expired.';
    return;
  }
  pending.textContent='Opening your private setup…';
  fetch('/setup/administrator/proof',{method:'POST',headers:{'Content-Type':'text/plain'},body:proof,cache:'no-store'})
    .then(response=>{
      if(!response.ok)throw Error('Setup proof was refused');
      location.replace('/setup/administrator');
    })
    .catch(()=>{pending.textContent='This private setup link could not be opened. Use the private link from your Studio operator.';});
})();
