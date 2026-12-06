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
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users, name TEXT NOT NULL, model TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner);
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
    guestInfo,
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
      let user,secret,salt,invitation;
      if(register){
        if(password.length<12)throw new Problem(400,'Use a password of at least 12 characters.');
        invitation=digest(String(fields.invite||''));
        if(!guest&&!sql('SELECT 1 FROM invites WHERE hash=? AND until>?').get(invitation,Date.now()))throw new Problem(403,'Open Studio as a guest or use a valid invitation.');
        salt=token();secret=await passwordKey(password,salt);user=guest||randomUUID();
      }else{
        const row=sql('SELECT * FROM users WHERE login=?').get(login);
        const key=await passwordKey(password,row?.salt||'studio-absent-account');
        if(!row||!timingSafeEqual(key,row.secret))throw new Problem(401,'Email or password was incorrect.');
        user=row.id;
      }
      return transaction(()=>{
        if(guest&&(this.user(guestSession)!==guest||!guestInfo(guest)))throw new Problem(409,'This guest project changed. Reopen Your Projects.');
        if(register){
          if(!guest&&!sql('DELETE FROM invites WHERE hash=? AND until>?').run(invitation,Date.now()).changes)throw new Problem(403,'Invitation already used or expired.');
          if(sql('SELECT 1 FROM users WHERE login=?').get(login))throw new Problem(409,'An account with this email may already exist. Try signing in.');
          if(guest)sql('UPDATE users SET login=?,salt=?,secret=? WHERE id=?').run(login,salt,secret,user);
          else sql('INSERT INTO users VALUES(?,?,?,?)').run(user,login,salt,secret);
        }
        const scope=guest&&this.draftScope(guestSession);
        if(guest){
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
    user(value){return value&&sql('SELECT user FROM sessions LEFT JOIN guests ON owner=user WHERE hash=? AND sessions.until>? AND (guests.until IS NULL OR guests.until>?)').get(digest(value),Date.now(),Date.now())?.user;},
    logout(value){if(value)sql('DELETE FROM sessions WHERE hash=?').run(digest(value));},
    list(user){return sql('SELECT id,name,model FROM projects WHERE owner=? ORDER BY rowid DESC').all(user);},
    owned(user,id){return sql('SELECT id,name,model,owner FROM projects WHERE owner=? AND id=?').get(user,id);},
    create(user,name,model){
      if(guestInfo(user))throw new Problem(409,'Keep this project in an account to start another.');
      checkProjectCapacity();
      if(typeof name!=='string'||!name.trim()||name.length>100||!['shed','custom'].includes(model))throw new Problem(400,'Choose a project name and starting model.');
      if(sql('SELECT count(*) AS n FROM projects WHERE owner=?').get(user).n>=20)throw new Problem(409,'The beta supports 20 projects per account.');
      const id=randomUUID();sql('INSERT INTO projects VALUES(?,?,?,?)').run(id,user,name.trim(),model);return id;
    },
    close(){db.close();}
  };
}
