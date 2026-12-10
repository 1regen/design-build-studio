import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

const routes=new Set(['openai','anthropic']);
const aad=(owner,route)=>Buffer.from(JSON.stringify([owner,route]));
const safe=(status,message)=>Object.assign(new Error(message),{status});

function validateCredential(route,key,model){
  if(!routes.has(route)||typeof key!=='string'||key.length>2048||key.trim()!==key||key.length<8||/\s/.test(key)||
    typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model))
    throw safe(400,'Enter a provider key and model.');
}
function encrypt(masterKey,scope,key){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',masterKey,iv);
  cipher.setAAD(scope);
  const ciphertext=Buffer.concat([cipher.update(key,'utf8'),cipher.final()]);
  return {iv,tag:cipher.getAuthTag(),ciphertext};
}
function decrypt(masterKey,scope,row){
  try{
    const decipher=createDecipheriv('aes-256-gcm',masterKey,row.iv);
    decipher.setAAD(scope);
    decipher.setAuthTag(row.tag);
    return Buffer.concat([decipher.update(row.ciphertext),decipher.final()]).toString('utf8');
  }catch{throw safe(503,'This provider connection needs to be renewed.');}
}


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
      validateCredential(route,key,model);
      const sealed=encrypt(masterKey,aad(owner,route),key);
      upsert.run(owner,route,model,sealed.iv,sealed.tag,sealed.ciphertext);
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
      if(!row)throw safe(409,'Connect this provider in AI connections first.');
      return {model:row.model,key:decrypt(masterKey,aad(owner,route),row)};
    },
    clear(owner,route){
      if(!routes.has(route))throw safe(400,'Choose a supported provider.');
      drop.run(owner,route);
      return {route,model:null,connected:false};
    }
  };
}


export function openOperatorProviderVault({db,masterKey}){
  if(!Buffer.isBuffer(masterKey)||masterKey.length!==32)throw Error('Configure a 32-byte Studio provider vault key.');
  db.exec('CREATE TABLE IF NOT EXISTS hosted_operator_provider(slot INTEGER PRIMARY KEY CHECK(slot=1),route TEXT NOT NULL,model TEXT NOT NULL,iv BLOB NOT NULL,tag BLOB NOT NULL,ciphertext BLOB NOT NULL)');
  const view=db.prepare('SELECT route,model FROM hosted_operator_provider WHERE slot=1');
  const load=db.prepare('SELECT route,model,iv,tag,ciphertext FROM hosted_operator_provider WHERE slot=1');
  const save=db.prepare('INSERT OR REPLACE INTO hosted_operator_provider VALUES(1,?,?,?,?,?)');
  const clear=db.prepare('DELETE FROM hosted_operator_provider WHERE slot=1');
  const scope=route=>aad('studio-funded-provider',route);
  return {
    status:()=>view.get()||null,
    set(route,{key,model}){
      validateCredential(route,key,model);
      const sealed=encrypt(masterKey,scope(route),key);
      save.run(route,model,sealed.iv,sealed.tag,sealed.ciphertext);
    },
    read(){
      const row=load.get();
      if(!row)return null;
      return {route:row.route,model:row.model,key:decrypt(masterKey,scope(row.route),row)};
    },
    clear:()=>clear.run()
  };
}
