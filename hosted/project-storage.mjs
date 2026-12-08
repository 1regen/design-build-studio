import {mkdirSync,existsSync} from 'node:fs';
import {unlink,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Problem} from './accounts.mjs';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest=/^[a-f0-9]{64}$/;
const revisions=file=>({
  design:file.design.revision,budget:file.budget.revision,
  foundation:file.foundationRevision??0,dialogue:file.dialogue?.revision??0
});

export function projectStorage({accounts,services,data,checkSpace,inspectTransfer,stageProject,makeTransfer,fingerprint}){
  const root=join(data,'projects'),creating=new Set();
  function project(owner,id,guard){
    guard();
    const row=accounts.owned(owner,id);
    if(!row)throw new Problem(404,'Project unavailable.');
    return row;
  }
  function editable(bytes){
    let archive;
    try{archive=inspectTransfer(bytes);}catch(error){throw new Problem(400,error.message);}
    if(archive.kind!=='project'||archive.projects.length!==1||archive.library||archive.savedFolder||archive.projects[0].savedFolder)
      throw new Problem(400,'Choose a single editable project without its offline library.');
    return archive.projects[0];
  }
  async function checkpoint(upstream){
    const answer=await fetch(upstream+'/api/project-checkpoint',{redirect:'error',signal:AbortSignal.timeout(20000)});
    if(!answer.ok)throw new Problem(502,'Studio could not read the current project.');
    return answer.json();
  }
  async function current(owner,id,guard){
    const row=project(owner,id,guard);
    return services.use(row,async upstream=>{
      const file=await checkpoint(upstream);
      project(owner,id,guard);
      return {row,file};
    });
  }
  async function cleanFolder(folder){
    for(const suffix of ['','-wal','-shm','-journal']){
      await unlink(join(folder,'project.sqlite'+suffix)).catch(error=>{if(error.code!=='ENOENT')throw error;});
    }
    await rmdir(folder).catch(error=>{if(error.code!=='ENOENT')throw error;});
  }
  return {
    list(owner,guard){guard();return accounts.list(owner);},
    async read(owner,id,guard){
      const {row,file}=await current(owner,id,guard);
      return makeTransfer([{key:id,name:row.name,file}]);
    },
    async create(owner,key,bytes,guard){
      guard();
      const {file,name,digest:content}=editable(bytes);
      const id=key?accounts.projectOperation(owner,'device',key,content):randomUUID();
      if(accounts.owned(owner,id)){
        const digest=accounts.projectReceipt(id);
        if(!digest)throw new Problem(409,'This upload already created a cloud project. Open the cloud copy to continue. Your Windows copy is intact.');
        return {id,digest};
      }
      if(creating.has(id))throw new Problem(409,'This upload is still being saved. Try again shortly.');
      creating.add(id);
      try{
        checkSpace(data,id,false,bytes.length);
        mkdirSync(root,{recursive:true,mode:0o700});
        const folder=join(root,id);
        if(existsSync(folder))await cleanFolder(folder);
        mkdirSync(folder,{mode:0o700});
        try{
          const saved=await stageProject(join(folder,'project.sqlite'),file,{readBack:true});
          const digest=fingerprint(saved);
          checkSpace(data,id,false);guard();
          accounts.create(owner,name.slice(0,100),file.project.model,id,file.project.id,digest);
          return {id,digest};
        }catch(error){
          await cleanFolder(folder);
          if(error.status)throw error;
          throw new Problem(400,'Studio could not restore the contents of this file.');
        }
      }finally{creating.delete(id);}
    },
    async update(owner,id,bytes,guard){
      const row=project(owner,id,guard),entry=editable(bytes);
      if(!uuid.test(id)||entry.key!==id||!digest.test(entry.base||''))
        throw new Problem(409,'Choose an editable file that was opened from this cloud project.');
      checkSpace(data,id,false,bytes.length);
      return services.use(row,async upstream=>{
        const current=await checkpoint(upstream);
        project(owner,id,guard);
        if(entry.digest===fingerprint(current))return {id,digest:entry.digest};
        if(entry.base!==fingerprint(current))throw new Problem(409,'The cloud project has changed. Both copies are intact.');
        const result=await fetch(upstream+'/api/project-checkpoint',{method:'PUT',headers:{'content-type':'application/json'},
          body:JSON.stringify({file:entry.file,expected:revisions(current)}),redirect:'error',signal:AbortSignal.timeout(25000)});
        if(!result.ok){
          const error=await result.json().catch(()=>null);
          throw new Problem(result.status,error?.error||'Studio could not restore this file.');
        }
        const saved=await checkpoint(upstream);
        project(owner,id,guard);
        return {id,digest:fingerprint(saved)};
      });
    }
  };
}
