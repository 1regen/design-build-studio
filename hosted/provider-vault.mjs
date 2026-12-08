import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

const routes=new Set(['openai','anthropic']);
const aad=(owner,route)=>Buffer.from(JSON.stringify([owner,route]));
const safe=(status,message)=>Object.assign(new Error(message),{status});

// The server supplies both the validated account ID and a key held in the hosting secret store.
// These credentials stay outside project databases, exports, and project workers.
export function openProviderVault({db,masterKey,canConnect}){
  if(!Buffer.isBuffer(masterKey)||masterKey.length!==32)throw Error('Configure a 32-byte Studio provider vault key.');
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_provider_connections(
    owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    route TEXT NOT NULL, model TEXT NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL, ciphertext BLOB NOT NULL,
    PRIMARY KEY(owner,route))`);
  const upsert=db.prepare(`INSERT INTO hosted_provider_connections VALUES(?,?,?,?,?,?)
    ON CONFLICT(owner,route) DO UPDATE SET model=excluded.model,iv=excluded.iv,tag=excluded.tag,ciphertext=excluded.ciphertext`);
  const select=db.prepare('SELECT model,iv,tag,ciphertext FROM hosted_provider_connections WHERE owner=? AND route=?');
  const drop=db.prepare('DELETE FROM hosted_provider_connections WHERE owner=? AND route=?');
  function authorize(owner,route){
    if(!routes.has(route))throw safe(400,'Choose a supported provider.');
    if(!canConnect(owner))throw safe(403,'This account cannot use a personal model connection.');
  }
  return {
    set(owner,route,{key,model}){
      authorize(owner,route);
      if(typeof key!=='string'||key.length>2048||key.trim()!==key||key.length<8||/\s/.test(key)||
        typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/.test(model))
        throw safe(400,'Enter a provider key and model.');
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',masterKey,iv);
      cipher.setAAD(aad(owner,route));
      const ciphertext=Buffer.concat([cipher.update(key,'utf8'),cipher.final()]);
      upsert.run(owner,route,model,iv,cipher.getAuthTag(),ciphertext);
      return {route,model,connected:true};
    },
    status(owner,route){
      authorize(owner,route);
      const row=select.get(owner,route);
      return {route,model:row?.model||null,connected:Boolean(row)};
    },
    readForProvider(owner,route){
      authorize(owner,route);
      const row=select.get(owner,route);
      if(!row)throw safe(409,'Connect this provider in Storage settings first.');
      try{
        const decipher=createDecipheriv('aes-256-gcm',masterKey,row.iv);
        decipher.setAAD(aad(owner,route));
        decipher.setAuthTag(row.tag);
        return {model:row.model,key:Buffer.concat([decipher.update(row.ciphertext),decipher.final()]).toString('utf8')};
      }catch{throw safe(503,'This provider connection needs to be renewed.');}
    },
    clear(owner,route){
      if(!routes.has(route))throw safe(400,'Choose a supported provider.');
      drop.run(owner,route);
      return {route,model:null,connected:false};
    }
  };
}

