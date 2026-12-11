import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import {openCloudDevices} from './cloud-devices.mjs';
import {openOperatorProviderVault,openProviderVault} from './provider-vault.mjs';

const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
export class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function openAccounts(dir) {
  const db = new DatabaseSync(join(dir,'accounts.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, secret BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS imported_invites(hash TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS first_admin_invite(login TEXT PRIMARY KEY, hash TEXT NOT NULL, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS account_activations(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE, hash TEXT NOT NULL, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users, name TEXT NOT NULL, model TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner);
    CREATE TABLE IF NOT EXISTS project_sources (id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS guests(owner TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS browser_editors(project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      actor TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS expired_folders(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS guided_guests(owner TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
      project TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,intake TEXT,content TEXT);
    CREATE TABLE IF NOT EXISTS draft_scopes(hash TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, scope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS attempts(key TEXT PRIMARY KEY, since INTEGER NOT NULL, count INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS operator_usage(owner TEXT NOT NULL REFERENCES users ON DELETE CASCADE, month TEXT NOT NULL, used INTEGER NOT NULL,
      PRIMARY KEY(owner,month));
    CREATE TABLE IF NOT EXISTS account_ai_access(owner TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
      personal INTEGER NOT NULL DEFAULT 0, operator INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS retired_accounts(owner TEXT PRIMARY KEY REFERENCES users, retired INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS project_operations(owner TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
      kind TEXT NOT NULL, token TEXT NOT NULL, content TEXT NOT NULL, project TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
      PRIMARY KEY(owner,kind,token));
    CREATE TABLE IF NOT EXISTS device_project_receipts(
      project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, digest TEXT NOT NULL);`);
  const sql = statement => db.prepare(statement);
  const hour = 3600000;
  function throttle(key,max) {
    const now=Date.now();
    sql('DELETE FROM attempts WHERE since < ?').run(now-hour);
    const {count}=sql('INSERT INTO attempts VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count').get(digest(key),now);
    if(count>max) throw new Problem(429,'Too many sign-in attempts. Try again later.');
  }
  let pending=0;
  async function passwordKey(password,salt) {
    if(pending>=2) throw new Problem(503,'Sign-in is busy. Try again shortly.');
    pending++;
    try{return await derive(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});}
    finally{pending--;}
  }
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  transaction(()=>{
    const exists=sql("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_access'").get();
    db.exec("CREATE TABLE IF NOT EXISTS account_access(user TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE, cloud INTEGER NOT NULL DEFAULT 0, admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0)");
    if(!exists)sql("INSERT INTO account_access(user,cloud) SELECT id,1 FROM users WHERE NOT EXISTS (SELECT 1 FROM guests WHERE owner=id)").run();
  });
  const retired=user=>Boolean(user&&sql('SELECT 1 FROM retired_accounts WHERE owner=?').get(user));
  function access(user){
    const row=user&&sql('SELECT cloud,admin,disabled FROM account_access WHERE user=?').get(user);
    return {cloud:Boolean(row?.cloud),admin:Boolean(row?.admin),disabled:Boolean(row?.disabled)};
  }
  function consumeInvite(code){
    if(!sql('DELETE FROM invites WHERE hash=? AND until>?').run(digest(code),Date.now()).changes)
      throw new Problem(403,'Invitation already used, invalid or expired.');
  }
  function checkFirstAdmin(){
    if(sql('SELECT 1 FROM account_access WHERE admin=1').get())throw new Problem(409,'Studio already has an administrator.');
  }
  function grantFirstAdmin(user){
    checkFirstAdmin();
    sql('UPDATE account_access SET admin=1 WHERE user=?').run(user);
    sql('DELETE FROM first_admin_invite').run();
  }
  function requireAdmin(actor){
    const roles=access(actor);
    if(!roles.admin||roles.disabled)throw new Problem(403,'Administrator access required.');
  }
  function guestInfo(user){return sql('SELECT until FROM guests WHERE owner=?').get(user);}
  const devices=openCloudDevices({db,transaction,
    canUseCloud:owner=>{const a=access(owner);return a.cloud&&!a.disabled&&!retired(owner);},
    canUseDesigner:owner=>aiAccess(owner).operator,
    canPublish:owner=>{const roles=access(owner);return roles.admin&&!roles.disabled&&!retired(owner);}});
  function aiAccess(owner){
    const enabled=Boolean(owner&&sql('SELECT 1 FROM users WHERE id=?').get(owner)&&!guestInfo(owner)&&!access(owner).disabled&&!retired(owner));
    const row=enabled&&sql('SELECT operator FROM account_ai_access WHERE owner=?').get(owner);
    return {personal:enabled,operator:Boolean(row?.operator)};
  }
  function checkProjectCapacity(){
    if(sql('SELECT count(*) AS n FROM projects').get().n>=256)
      throw new Problem(503,'Studio has reached its project capacity. Existing projects can still open.');
  }
  function clearGuest(owner){
    sql('DELETE FROM sessions WHERE user=?').run(owner);
    sql('DELETE FROM users WHERE id=?').run(owner);
  }
  return {
    guestInfo, access, devices, aiAccess,
    providerVault(masterKey){return openProviderVault({db,masterKey,canConnect:owner=>aiAccess(owner).personal});},
    operatorProviderVault(masterKey){return openOperatorProviderVault({db,masterKey});},
    canBootstrapProvider(proofHash){
      return Boolean(sql('SELECT 1 FROM account_access WHERE admin=1 AND disabled=0').get()&&
        !sql('SELECT 1 FROM imported_invites WHERE hash=?').get('ai-provider:'+proofHash));
    },
    saveBootstrappedProvider(proofHash,save){
      return transaction(()=>{
        if(!this.canBootstrapProvider(proofHash))throw new Problem(403,'Studio AI setup is unavailable.');
        save();
        sql('INSERT INTO imported_invites VALUES(?)').run('ai-provider:'+proofHash);
      });
    },
    operatorAllowance({account,total}){
      if(!Number.isSafeInteger(account)||!Number.isSafeInteger(total)||account<1||total<account||total>5000)throw Error('Choose bounded Studio AI reading allowances.');
      return {use(owner){transaction(()=>{
        if(!aiAccess(owner).operator)throw new Problem(403,'Studio AI access changed.');
        const month=new Date().toISOString().slice(0,7);
        const own=sql('SELECT used FROM operator_usage WHERE owner=? AND month=?').get(owner,month)?.used||0;
        const aggregate=sql('SELECT COALESCE(sum(used),0) AS used FROM operator_usage WHERE month=?').get(month).used;
        if(own>=account||aggregate>=total)throw new Problem(429,'This month’s Studio AI allowance has been used.');
        sql('INSERT INTO operator_usage VALUES(?,?,1) ON CONFLICT(owner,month) DO UPDATE SET used=used+1').run(owner,month);
      });}};
    },
    changeAiAccess(actor,target,field,enabled){
      if(!['personal','operator'].includes(field)||typeof enabled!=='boolean')throw new Problem(400,'Choose an AI access setting.');
      transaction(()=>{
        requireAdmin(actor);
        if(retired(target)||!sql('SELECT 1 FROM account_access WHERE user=?').get(target))throw new Problem(404,'Account unavailable.');
        sql('INSERT INTO account_ai_access(owner) VALUES(?) ON CONFLICT(owner) DO NOTHING').run(target);
        sql('UPDATE account_ai_access SET '+field+'=? WHERE owner=?').run(Number(enabled),target);
      });
      if(field==='operator'&&!enabled)devices.revokeAll(target,'designer');
    },
    removeSignIn(actor,target,confirmation,isBusy){
      transaction(()=>{
        requireAdmin(actor);
        const row=sql('SELECT u.login,a.admin FROM users u JOIN account_access a ON u.id=a.user WHERE u.id=?').get(target);
        if(!row||retired(target))throw new Problem(404,'Account unavailable.');
        if(row.admin||actor===target)throw new Problem(409,'An administrator account cannot be removed here.');
        if(confirmation!==row.login)throw new Problem(400,'Type the exact account email to confirm.');
        if(isBusy(target))throw new Problem(409,'This account is saving work. Try again shortly.');
        sql('INSERT INTO retired_accounts VALUES(?,?)').run(target,Date.now());
        sql("UPDATE users SET login=?,salt='',secret=X'' WHERE id=?").run('retired-'+target+'@studio.invalid',target);
        sql('UPDATE account_access SET disabled=1,cloud=0 WHERE user=?').run(target);
        sql('DELETE FROM account_ai_access WHERE owner=?').run(target);
        sql('DELETE FROM account_activations WHERE user=?').run(target);
        sql('DELETE FROM sessions WHERE user=?').run(target);
        if(sql("SELECT 1 FROM sqlite_master WHERE name='hosted_provider_connections'").get())
          sql('DELETE FROM hosted_provider_connections WHERE owner=?').run(target);
      });
      devices.revokeAll(target);
    },
    projectOperation(owner,kind,key,content){
      return transaction(()=>{
        const old=sql('SELECT project,content FROM project_operations WHERE owner=? AND kind=? AND token=?').get(owner,kind,key);
        if(old){
          if(old.content!==content)throw new Problem(409,'This request already belongs to a different saved project.');
          return old.project;
        }
        const now=Date.now();
        sql('DELETE FROM project_operations WHERE created<? AND NOT EXISTS(SELECT 1 FROM projects WHERE id=project)').run(now-hour);
        if(sql('SELECT count(*) AS n FROM project_operations WHERE owner=?').get(owner).n>=32)throw new Problem(429,'Too many project requests. Try again later.');
        const id=randomUUID();
        sql('INSERT INTO project_operations VALUES(?,?,?,?,?,?)').run(owner,kind,key,content,id,now);
        return id;
      });
    },
    projectReceipt(id){return sql('SELECT digest FROM device_project_receipts WHERE project=?').get(id)?.digest;},
    claim(accountSession,guestSession){
      transaction(()=>{
        const actor=this.user(accountSession),guest=this.user(guestSession);
        if(!guest||!guestInfo(guest))throw new Problem(409,'Your guest project is no longer available.');
        if(!access(actor).cloud)throw new Problem(403,'Cloud storage is required.');
        if(this.list(actor).length>=20)throw new Problem(409,'This account is full.');
        const scope=this.draftScope(guestSession);
        sql('UPDATE projects SET owner=? WHERE owner=?').run(actor,guest);
        sql('INSERT OR REPLACE INTO draft_scopes VALUES(?,?)').run(digest(accountSession),scope);
        clearGuest(guest);
      });
    },
    bootstrapAdmin(login){
      const target=sql('SELECT id FROM users WHERE login=?').get(login.trim().toLowerCase());
      if(!target||guestInfo(target.id)||access(target.id).disabled)throw new Problem(404,'Choose an existing enabled account.');
      sql('UPDATE account_access SET admin=1 WHERE user=?').run(target.id);
    },
    inviteFirstAdmin(email){
      const login=String(email||'').trim().toLowerCase();
      if(!/^[^\s@]{1,100}@[^\s@]{1,150}$/.test(login))throw new Problem(400,'Enter the administrator email address.');
      return transaction(()=>{
        checkFirstAdmin();
        const code=token();
        sql('DELETE FROM first_admin_invite').run();
        sql('INSERT INTO first_admin_invite VALUES(?,?,?)').run(login,digest(code),Date.now()+7*24*hour);
        return code;
      });
    },
    operatorFirstAdminStatus(actor,email,proofHash){
      const target=sql('SELECT id FROM users WHERE login=?').get(email)?.id;
      const current=access(target);
      if(current.admin&&!current.disabled)return actor===target?'active':actor?'switch':'sign-in';
      if(sql('SELECT 1 FROM account_access WHERE admin=1').get()||
        sql('SELECT 1 FROM imported_invites WHERE hash=?').get('first-admin:'+proofHash))return 'closed';
      if(sql('SELECT 1 FROM first_admin_invite WHERE until>?').get(Date.now()))return 'pending';
      if(!actor)return 'sign-in';
      return actor===target&&!current.disabled&&!guestInfo(actor)&&!retired(actor)?'confirm':'switch';
    },
    redeemOperatorFirstAdmin(actor,email,proofHash,expires){
      transaction(()=>{
        if(Date.now()>=expires||this.operatorFirstAdminStatus(actor,email,proofHash)!=='confirm')
          throw new Problem(403,'This account cannot activate the private setup. Reopen the setup page.');
        grantFirstAdmin(actor);
        sql('INSERT INTO imported_invites VALUES(?)').run('first-admin:'+proofHash);
      });
    },
    redeemFirstAdmin(actor,code){
      transaction(()=>{
        const row=actor&&sql('SELECT login FROM users WHERE id=?').get(actor);
        if(!row||guestInfo(actor)||access(actor).disabled||
          !sql('SELECT 1 FROM first_admin_invite WHERE login=? AND hash=? AND until>?').get(row.login,digest(code),Date.now()))
          throw new Problem(403,'That code is invalid, expired, or belongs to a different account.');
        grantFirstAdmin(actor);
      });
    },
    adminAccounts(actor){
      requireAdmin(actor);
      return sql('SELECT u.id,u.login,a.cloud,a.admin,a.disabled,COALESCE(ai.personal,0) AS personal,COALESCE(ai.operator,0) AS operator, EXISTS(SELECT 1 FROM account_activations WHERE user=u.id) AS pending FROM account_access a JOIN users u ON u.id=a.user LEFT JOIN account_ai_access ai ON ai.owner=u.id WHERE NOT EXISTS(SELECT 1 FROM retired_accounts WHERE owner=u.id) ORDER BY u.login').all();
    },
    changeAccess(actor,target,action){
      transaction(()=>{
        requireAdmin(actor);
        if(retired(target)||!sql('SELECT 1 FROM account_access WHERE user=?').get(target))throw new Problem(404,'Account unavailable.');
        if(actor===target&&action==='disable')throw new Problem(409,'You cannot disable your own account.');
        const changes={grant:'cloud=1',revoke:'cloud=0',disable:'disabled=1',enable:'disabled=0'};
        if(!Object.hasOwn(changes,action))throw new Problem(400,'Choose an account action.');
        sql('UPDATE account_access SET '+changes[action]+' WHERE user=?').run(target);
        if(action==='disable')sql('DELETE FROM sessions WHERE user=?').run(target);
      });
      if(action==='revoke')devices.revokeAll(target,'cloud');
      if(action==='disable')devices.revokeAll(target);
    },
    adminInvite(actor){requireAdmin(actor);return this.invite();},
    addAccount(actor,email,cloud){
      const login=String(email||'').trim().toLowerCase();
      if(!/^[^\s@]{1,100}@[^\s@]{1,150}$/.test(login))throw new Problem(400,'Enter an email address.');
      const id=randomUUID(),code=token();
      transaction(()=>{
        requireAdmin(actor);
        const existing=sql('SELECT id FROM users WHERE login=?').get(login)?.id;
        if(existing){
          if(!sql('UPDATE account_activations SET hash=?,until=? WHERE user=?').run(digest(code),Date.now()+7*24*hour,existing).changes)
            throw new Problem(409,'An account with this email already exists.');
          sql('UPDATE account_access SET cloud=? WHERE user=?').run(Number(cloud),existing);
        }else{
          sql("INSERT INTO users VALUES(?,?,'',X'')").run(id,login);
          sql('INSERT INTO account_access(user,cloud) VALUES(?,?)').run(id,Number(cloud));
          sql('INSERT INTO account_activations VALUES(?,?,?)').run(id,digest(code),Date.now()+7*24*hour);
        }
      });
      return code;
    },
    redeem(actor,code){
      transaction(()=>{
        if(!sql('SELECT 1 FROM account_access WHERE user=? AND disabled=0').get(actor))throw new Problem(403,'Sign in to redeem an invitation.');
        if(access(actor).cloud)throw new Problem(409,'This account already has cloud storage.');
        consumeInvite(code);
        sql('UPDATE account_access SET cloud=1 WHERE user=?').run(actor);
      });
    },
    guidedGuest(owner){return sql('SELECT project,intake FROM guided_guests WHERE owner=?').get(owner);},
    setGuidedGuest(owner,name,intake,content){return transaction(()=>{
      const row=sql('SELECT project,intake,content FROM guided_guests WHERE owner=?').get(owner);
      if(!row)throw new Problem(403,'Start a new temporary project before adding a brief.');
      if(row.intake&&(row.intake!==intake||row.content!==content))throw new Problem(409,'This temporary project already has a brief.');
      if(!row.intake){
        sql('UPDATE projects SET name=? WHERE id=? AND owner=?').run(name.trim(),row.project,owner);
        sql('UPDATE guided_guests SET intake=?,content=? WHERE owner=?').run(intake,content,owner);
      }
      return row.project;
    });},
    browserProject(actor,scope,id){
      return sql(`SELECT p.*,s.source,g.until AS expiresAt,1 AS browserTemporary
        FROM browser_editors b JOIN projects p ON p.id=b.project JOIN guests g ON g.owner=p.owner
        LEFT JOIN project_sources s ON s.id=p.id
        WHERE b.actor=? AND b.scope=? AND b.project=? AND g.until>?`).get(actor,scope,id,Date.now());
    },
    endBrowserProjects(actor,scope,id=null){
      sql(`UPDATE guests SET until=0 WHERE owner IN (
        SELECT p.owner FROM projects p JOIN browser_editors b ON b.project=p.id
        WHERE b.actor=? AND b.scope=? AND (? IS NULL OR p.id=?))`).run(actor,scope,id,id);
    },
    beginGuest(peer,model,guided=false,browser=null){
      if(!['shed','custom'].includes(model))throw new Problem(400,'Choose a starting model.');
      throttle('guest-total',40);throttle('guest-peer:'+peer,20);
      return transaction(()=>{
        if(sql('SELECT count(*) AS n FROM guests').get().n>=40)throw new Problem(503,'Guest spaces are full. Try again later or sign in to your account.');
        checkProjectCapacity();
        const owner=randomUUID(),id=randomUUID(),session=token(),until=Date.now()+(browser?6:7*24)*hour;
        sql("INSERT INTO users VALUES(?,?,'',X'')").run(owner,owner);
        sql('INSERT INTO guests VALUES(?,?)').run(owner,until);
        if(!browser)sql('INSERT INTO sessions VALUES(?,?,?)').run(digest(session),owner,until);
        sql('INSERT INTO projects VALUES(?,?,?,?)').run(id,owner,browser?.name||(model==='shed'?'My Shed study':'My first design'),model);
        if(browser){
          sql('INSERT INTO browser_editors(project,actor,scope) VALUES(?,?,?)').run(id,browser.actor,browser.scope);
          if(browser.source)sql('INSERT INTO project_sources(id,source) VALUES(?,?)').run(id,browser.source);
        }
        if(guided)sql('INSERT INTO guided_guests(owner,project) VALUES(?,?)').run(owner,id);
        return {id,session:browser?null:session,until};
      });
    },
    expireGuests(){
      transaction(()=>{
        for(const {owner} of sql('SELECT owner FROM guests WHERE until<=?').all(Date.now())){
          sql('INSERT OR IGNORE INTO expired_folders SELECT id FROM projects WHERE owner=?').run(owner);
          sql('DELETE FROM projects WHERE owner=?').run(owner);
          clearGuest(owner);
        }
      });
      return sql('SELECT id FROM expired_folders').all();
    },
    removedFolder(id){sql('DELETE FROM expired_folders WHERE id=?').run(id);},
    draftScope(session){const hash=digest(session);return sql('SELECT scope FROM draft_scopes WHERE hash=?').get(hash)?.scope||hash.slice(0,24);},
    bootstrap(value){
      if(!value?.trim())return;
      const hashes=[...new Set(value.split(',').map(entry=>entry.trim().toLowerCase()))];
      if(hashes.some(hash=>!/^[a-f0-9]{64}$/.test(hash)))throw Error('Expected SHA-256 invitation digests.');
      db.exec('BEGIN IMMEDIATE');
      try{
        for(const hash of hashes){
          if(sql('INSERT OR IGNORE INTO imported_invites VALUES(?)').run(hash).changes)
            sql('INSERT OR IGNORE INTO invites VALUES(?,?)').run(hash,Date.now()+7*24*hour);
        }
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    },
    invite(){const code=token();sql('DELETE FROM invites WHERE until <= ?').run(Date.now());sql('INSERT INTO invites VALUES(?,?)').run(digest(code),Date.now()+7*24*hour);return code;},
    async authenticate(fields,register,peer,guestSession=null) {
      const login=String(fields.email||'').trim().toLowerCase(), password=String(fields.password||'');
      if(!/^[^\s@]{1,100}@[^\s@]{1,150}$/.test(login)||password.length>256||!password)throw new Problem(400,'Enter an email address and password.');
      throttle('peer:'+peer,250);throttle('account:'+login,16);
      const guest=guestSession&&this.user(guestSession);
      if(guestSession&&(!guest||!guestInfo(guest)))throw new Problem(409,'This guest session changed. Reopen Your Projects.');
      let user,secret,salt,invitation,activation;
      if(register){
        if(password.length<12)throw new Problem(400,'Use a password of at least 12 characters.');
        invitation=String(fields.invite||'').trim();
        activation=invitation&&sql('SELECT a.user FROM account_activations a JOIN users u ON u.id=a.user WHERE u.login=? AND a.hash=? AND a.until>?').get(login,digest(invitation),Date.now())?.user;
        salt=token();secret=await passwordKey(password,salt);user=activation||(invitation&&guest?guest:randomUUID());
      }else{
        const row=sql('SELECT * FROM users WHERE login=?').get(login);
        const key=await passwordKey(password,row?.salt||'studio-absent-account');
        if(!row||row.secret.length!==key.length||!timingSafeEqual(key,row.secret)||access(row.id).disabled)throw new Problem(401,'Email or password was incorrect.');
        user=row.id;
      }
      return transaction(()=>{
        const firstAdmin=register&&invitation&&Boolean(sql('SELECT 1 FROM first_admin_invite WHERE login=? AND hash=? AND until>?').get(login,digest(invitation),Date.now()));
        if(guest&&(this.user(guestSession)!==guest||!guestInfo(guest)))throw new Problem(409,'This guest project changed. Reopen Your Projects.');
        if(access(user).disabled)throw new Problem(401,'Email or password was incorrect.');
        if(register&&activation){
          if(!sql('DELETE FROM account_activations WHERE user=? AND hash=? AND until>?').run(user,digest(invitation),Date.now()).changes)
            throw new Problem(403,'Activation code already used or expired.');
          sql('UPDATE users SET salt=?,secret=? WHERE id=?').run(salt,secret,user);
        }else if(register){
          if(invitation&&!firstAdmin)consumeInvite(invitation);
          if(sql('SELECT 1 FROM users WHERE login=?').get(login))throw new Problem(409,'An account with this email may already exist. Try signing in.');
          if(user===guest)sql('UPDATE users SET login=?,salt=?,secret=? WHERE id=?').run(login,salt,secret,user);
          else sql('INSERT INTO users VALUES(?,?,?,?)').run(user,login,salt,secret);
          sql('INSERT INTO account_access(user,cloud) VALUES(?,?)').run(user,Number(Boolean(invitation)));
        }
        if(firstAdmin)grantFirstAdmin(user);
        if(guest&&!register&&!access(user).cloud)throw new Problem(403,'Cloud storage is required to keep this project. You can sign in without moving it.');
        const claim=guest&&access(user).cloud;
        const scope=claim&&this.draftScope(guestSession);
        if(claim){
          if(user!==guest){
            if(this.list(user).length>=20)throw new Problem(409,'This account is full. Your guest project is still available. Keep it with a different account, or sign in separately.');
            sql('UPDATE projects SET owner=? WHERE owner=?').run(user,guest);
            clearGuest(guest);
          }else{
            sql('DELETE FROM sessions WHERE user=?').run(guest);
            sql('DELETE FROM guests WHERE owner=?').run(guest);
          }
        }
        sql('DELETE FROM attempts WHERE key=?').run(digest('account:'+login));
        sql('DELETE FROM sessions WHERE until<=?').run(Date.now());
        const value=token(),hash=digest(value);
        sql('INSERT INTO sessions VALUES(?,?,?)').run(hash,user,Date.now()+7*24*hour);
        if(scope)sql('INSERT INTO draft_scopes VALUES(?,?)').run(hash,scope);
        return value;
      });
    },
    user(value){return value&&sql('SELECT sessions.user FROM sessions LEFT JOIN guests ON owner=sessions.user LEFT JOIN account_access a ON a.user=sessions.user WHERE hash=? AND sessions.until>? AND (guests.until IS NULL OR guests.until>?) AND COALESCE(a.disabled,0)=0').get(digest(value),Date.now(),Date.now())?.user;},
    logout(value){if(value)sql('DELETE FROM sessions WHERE hash=?').run(digest(value));},
    list(user){return sql('SELECT id,name,model FROM projects WHERE owner=? ORDER BY rowid DESC').all(user);},
    owned(user,id){return (guestInfo(user)||access(user).cloud)&&sql('SELECT p.id,name,model,owner,source FROM projects p LEFT JOIN project_sources s ON p.id=s.id WHERE owner=? AND p.id=?').get(user,id);},
    rename(owner,id,previous,name){
      if(typeof name!=='string'||!name.trim()||name.trim().length>100 || /[\u0000-\u001f\u007f]/u.test(name))
        throw new Problem(400,'Enter a project name of up to 100 characters.');
      const updated=name.trim();
      const row=sql('SELECT name FROM projects WHERE id=? AND owner=?').get(id,owner);
      if(!row)throw new Problem(404,'Project unavailable.');
      if(row.name===updated)return updated;
      if(row.name!==previous)throw new Problem(409,'The project was renamed in another tab. Reopen Projects and try again.');
      if(!sql('UPDATE projects SET name=? WHERE id=? AND owner=? AND name=?').run(updated,id,owner,previous).changes)
        throw new Problem(409,'The project was renamed in another tab. Reopen Projects and try again.');
      return updated;
    },
    create(user,name,model,id=randomUUID(),source=null,deviceDigest=null){
      if(guestInfo(user))throw new Problem(409,'Keep this project in an account to start another.');
      if(!access(user).cloud)throw new Problem(403,'Cloud storage is required to create a saved project.');
      checkProjectCapacity();
      if(typeof name!=='string'||!name.trim()||name.length>100||!['shed','custom'].includes(model))throw new Problem(400,'Choose a project name and starting model.');
      if(sql('SELECT count(*) AS n FROM projects WHERE owner=?').get(user).n>=20)throw new Problem(409,'The beta supports 20 projects per account.');
      transaction(()=>{
        sql('INSERT INTO projects VALUES(?,?,?,?)').run(id,user,name.trim(),model);
        if(source)sql('INSERT INTO project_sources VALUES(?,?)').run(id,source);
        if(deviceDigest)sql('INSERT INTO device_project_receipts VALUES(?,?)').run(id,deviceDigest);
      });
      return id;
    },
    close(){db.close();}
  };
}
