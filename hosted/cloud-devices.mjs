import {createHash,randomBytes,randomUUID} from 'node:crypto';

const codeLifetime=10*60*1000;
const deviceLifetime=30*24*60*60*1000;
const digest=value=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const validSecret=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{43}$/.test(value);

// The caller owns the account database transaction and verifies the web session and origin.
// Neither the pairing code nor the device token is stored in plaintext.
export function openCloudDevices({db,transaction,canUseCloud,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloud_device_codes (
      hash TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cloud_device_codes_owner ON cloud_device_codes(owner);
    CREATE TABLE IF NOT EXISTS cloud_devices (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cloud_devices_owner ON cloud_devices(owner);
  `);
  const issue=db.prepare(`INSERT INTO cloud_device_codes VALUES(?,?,?)`);
  const clearCodes=db.prepare(`DELETE FROM cloud_device_codes WHERE owner=? OR expires<=?`);
  const findCode=db.prepare(`SELECT owner FROM cloud_device_codes WHERE hash=? AND expires>?`);
  const consume=db.prepare(`DELETE FROM cloud_device_codes WHERE hash=?`);
  const clearExpired=db.prepare(`DELETE FROM cloud_devices WHERE expires<=?`);
  const register=db.prepare(`INSERT INTO cloud_devices VALUES(?,?,?,?,?)`);
  const findDevice=db.prepare(`SELECT id,owner,expires FROM cloud_devices WHERE hash=? AND expires>?`);
  const list=db.prepare(`SELECT id,label,expires FROM cloud_devices WHERE owner=? AND expires>? ORDER BY expires`);
  const remove=db.prepare(`DELETE FROM cloud_devices WHERE owner=? AND id=?`);
  const removeAll=db.prepare(`DELETE FROM cloud_devices WHERE owner=?`);
  const count=db.prepare(`SELECT count(*) AS total FROM cloud_devices WHERE owner=? AND expires>?`);
  return {
    issue(owner){
      if(!canUseCloud(owner))return null;
      return transaction(()=>{
        const at=now(),value=secret();
        clearCodes.run(owner,at);
        issue.run(digest(value),owner,at+codeLifetime);
        return {code:value,expires:at+codeLifetime};
      });
    },
    redeem(value,label){
      if(!validSecret(value)||typeof label!=='string'||!label.trim()||label.length>80)return null;
      return transaction(()=>{
        const at=now(),key=digest(value),row=findCode.get(key,at);
        if(!row||!canUseCloud(row.owner)||count.get(row.owner,at).total>=12)return null;
        const token=secret(),id=randomUUID(),expires=at+deviceLifetime;
        consume.run(key);
        clearExpired.run(at);
        register.run(id,digest(token),row.owner,label.trim(),expires);
        return {id,token,expires,owner:row.owner};
      });
    },
    authenticate(value){
      if(!validSecret(value))return null;
      const row=findDevice.get(digest(value),now());
      return row&&canUseCloud(row.owner)?row:null;
    },
    list(owner){return list.all(owner,now());},
    revoke(owner,id){return Boolean(remove.run(owner,id).changes);},
    revokeAll(owner){transaction(()=>{clearCodes.run(owner,now());removeAll.run(owner);});}
  };
}

