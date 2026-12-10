import {createHash,randomBytes,randomUUID} from 'node:crypto';

const codeLifetime=10*60*1000;
const deviceLifetime=30*24*60*60*1000;
const digest=value=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const validSecret=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{43}$/.test(value);

function deviceQueries(db,namespace){
  const codes=namespace+'_device_codes',devices=namespace+'_devices';
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${codes} (
      hash TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${codes}_owner ON ${codes}(owner);
    CREATE TABLE IF NOT EXISTS ${devices} (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${devices}_owner ON ${devices}(owner);
  `);
  return {
    issue:db.prepare(`INSERT INTO ${codes} VALUES(?,?,?)`),
    clearCodes:db.prepare(`DELETE FROM ${codes} WHERE owner=? OR expires<=?`),
    findCode:db.prepare(`SELECT owner FROM ${codes} WHERE hash=? AND expires>?`),
    consume:db.prepare(`DELETE FROM ${codes} WHERE hash=?`),
    clearExpired:db.prepare(`DELETE FROM ${devices} WHERE expires<=?`),
    register:db.prepare(`INSERT INTO ${devices} VALUES(?,?,?,?,?)`),
    find:db.prepare(`SELECT id,owner,expires FROM ${devices} WHERE hash=? AND expires>?`),
    list:db.prepare(`SELECT id,label,expires FROM ${devices} WHERE owner=? AND expires>? ORDER BY expires`),
    remove:db.prepare(`DELETE FROM ${devices} WHERE owner=? AND id=?`),
    removeAll:db.prepare(`DELETE FROM ${devices} WHERE owner=?`),
    count:db.prepare(`SELECT count(*) AS total FROM ${devices} WHERE owner=? AND expires>?`)
  };
}

// Separate tables keep restricted credentials outside the cloud namespace on rollback.
export function openCloudDevices({db,transaction,canUseCloud,canUseDesigner=()=>false,canPublish=()=>false,now=Date.now}){
  const stores=new Map([
    ['cloud',{...deviceQueries(db,'cloud'),allowed:canUseCloud}],
    ['designer',{...deviceQueries(db,'designer'),allowed:canUseDesigner}],
    ['publication',{...deviceQueries(db,'publication'),allowed:canPublish}]
  ]);
  return {
    issue(owner,purpose='cloud'){
      const store=stores.get(purpose);
      if(!store)return null;
      return transaction(()=>{
        if(!store.allowed(owner))return null;
        const at=now(),value=secret();
        store.clearCodes.run(owner,at);
        store.issue.run(digest(value),owner,at+codeLifetime);
        return {code:value,expires:at+codeLifetime};
      });
    },
    redeem(value,label,purpose='cloud'){
      const store=stores.get(purpose);
      if(!store||!validSecret(value)||typeof label!=='string'||!label.trim()||label.length>80)return null;
      return transaction(()=>{
        const at=now(),key=digest(value),row=store.findCode.get(key,at);
        if(!row||!store.allowed(row.owner)||store.count.get(row.owner,at).total>=12)return null;
        const token=secret(),id=randomUUID(),expires=at+deviceLifetime;
        store.consume.run(key);
        store.clearExpired.run(at);
        store.register.run(id,digest(token),row.owner,label.trim(),expires);
        return {id,token,expires,owner:row.owner,purpose};
      });
    },
    authenticate(value){
      if(!validSecret(value))return null;
      const hash=digest(value),at=now();
      for(const [purpose,store] of stores){
        const row=store.find.get(hash,at);
        if(row&&store.allowed(row.owner))return {...row,purpose};
      }
      return null;
    },
    list(owner,purpose='cloud'){return stores.get(purpose)?.list.all(owner,now())||[];},
    revoke(owner,id,purpose='cloud'){return Boolean(stores.get(purpose)?.remove.run(owner,id).changes);},
    revokeAll(owner,purpose){
      transaction(()=>{
        for(const [kind,store] of stores){
          if(purpose&&kind!==purpose)continue;
          store.clearCodes.run(owner,now());
          store.removeAll.run(owner);
        }
      });
    }
  };
}
