import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';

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
    CREATE TABLE IF NOT EXISTS expired_folders(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS draft_scopes(hash TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, scope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS attempts(key TEXT PRIMARY KEY, since INTEGER NOT NULL, count INTEGER NOT NULL);`);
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
  function checkProjectCapacity(){
    if(sql('SELECT count(*) AS n FROM projects').get().n>=256)
      throw new Problem(503,'Studio has reached its project capacity. Existing projects can still open.');
  }
  function clearGuest(owner){
    sql('DELETE FROM sessions WHERE user=?').run(owner);
    sql('DELETE FROM users WHERE id=?').run(owner);
  }
  return {
    guestInfo, access,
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
      return sql('SELECT u.id,u.login,a.cloud,a.admin,a.disabled, EXISTS(SELECT 1 FROM account_activations WHERE user=u.id) AS pending FROM account_access a JOIN users u ON u.id=a.user ORDER BY u.login').all();
    },
    changeAccess(actor,target,action){
      transaction(()=>{
        requireAdmin(actor);
        if(!sql('SELECT 1 FROM account_access WHERE user=?').get(target))throw new Problem(404,'Account unavailable.');
        if(actor===target&&action==='disable')throw new Problem(409,'You cannot disable your own account.');
        const changes={grant:'cloud=1',revoke:'cloud=0',disable:'disabled=1',enable:'disabled=0'};
        if(!Object.hasOwn(changes,action))throw new Problem(400,'Choose an account action.');
        sql('UPDATE account_access SET '+changes[action]+' WHERE user=?').run(target);
        if(action==='disable')sql('DELETE FROM sessions WHERE user=?').run(target);
      });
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
    beginGuest(peer,model){
      if(!['shed','custom'].includes(model))throw new Problem(400,'Choose a starting model.');
      throttle('guest-total',40);throttle('guest-peer:'+peer,20);
      return transaction(()=>{
        if(sql('SELECT count(*) AS n FROM guests').get().n>=40)throw new Problem(503,'Guest spaces are full. Try again later or sign in to your account.');
        checkProjectCapacity();
        const owner=randomUUID(),id=randomUUID(),session=token(),until=Date.now()+7*24*hour;
        sql("INSERT INTO users VALUES(?,?,'',X'')").run(owner,owner);
        sql('INSERT INTO guests VALUES(?,?)').run(owner,until);
        sql('INSERT INTO sessions VALUES(?,?,?)').run(digest(session),owner,until);
        sql('INSERT INTO projects VALUES(?,?,?,?)').run(id,owner,model==='shed'?'My Shed study':'My first design',model);
        return {id,session};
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
    create(user,name,model,id=randomUUID(),source=null){
      if(guestInfo(user))throw new Problem(409,'Keep this project in an account to start another.');
      if(!access(user).cloud)throw new Problem(403,'Cloud storage is required to create a saved project.');
      checkProjectCapacity();
      if(typeof name!=='string'||!name.trim()||name.length>100||!['shed','custom'].includes(model))throw new Problem(400,'Choose a project name and starting model.');
      if(sql('SELECT count(*) AS n FROM projects WHERE owner=?').get(user).n>=20)throw new Problem(409,'The beta supports 20 projects per account.');
      transaction(()=>{
        sql('INSERT INTO projects VALUES(?,?,?,?)').run(id,user,name.trim(),model);
        if(source)sql('INSERT INTO project_sources VALUES(?,?)').run(id,source);
      });
      return id;
    },
    close(){db.close();}
  };
}
