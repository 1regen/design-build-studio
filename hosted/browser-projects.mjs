import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {Problem} from './accounts.mjs';

export const browserUploadLimit=12*1024*1024;
const inflatedLimit=32*1024*1024;
export async function openBrowserProject({req,account,session,accounts,data,readBody,checkSpace,inspectTransfer,stageProject,sweep}){
  if(!account||accounts.user(session)!==account)throw new Problem(401,'Open the guest Dashboard or sign in to open a browser project.');
  const scope=accounts.draftScope(session);
  const type=(req.headers['content-type']||'').split(';')[0];
  let name,model,source,file,length=0;
  if(type==='application/json'){
    const bytes=await readBody(req,2048);
    let input;try{input=JSON.parse(bytes);}catch{throw new Problem(400,'Choose a project name and starting model.');}
    name=input?.name;model=input?.model;
  }else if(type==='application/octet-stream'){
    const bytes=await readBody(req,browserUploadLimit);
    length=bytes.length;
    let archive;
    try{
      gunzipSync(bytes,{maxOutputLength:inflatedLimit});
      archive=inspectTransfer(bytes);
    }catch{throw new Problem(400,'Choose an editable Studio project within the browser storage limits.');}
    if(archive.kind!=='project'||archive.projects.length!==1||archive.library||archive.savedFolder||archive.projects[0].savedFolder)
      throw new Problem(400,'Choose a single editable project from the Project Dashboard.');
    ({name,file}=archive.projects[0]);model=file.project.model;source=file.project.id;
    const preferred=req.headers['x-studio-project-name'];
    if(typeof preferred==='string'){
      try{name=decodeURIComponent(preferred);}
      catch{throw new Problem(400,'Enter a valid project name.');}
    }
  }else throw new Problem(415,'Use the browser project form or choose an editable Studio file.');
  if(typeof name!=='string'||!name.trim()||name.trim().length>100||/[\u0000-\u001f\u007f]/u.test(name)||!['shed','custom'].includes(model))
    throw new Problem(400,'Choose a project name of up to 100 characters and a supported starting model.');
  if(accounts.user(session)!==account)throw new Problem(403,'Sign in again to open a browser project.');
  checkSpace(data,'new',true,length);
  const lease=accounts.beginGuest(req.socket.remoteAddress||'',model,false,{actor:account,scope,name:name.trim(),source});
  try{
    if(file){
      const folder=join(data,'projects',lease.id);
      mkdirSync(folder,{recursive:true,mode:0o700});
      await stageProject(join(folder,'project.sqlite'),file);
      checkSpace(data,lease.id,true);
    }
    if(accounts.user(session)!==account||!accounts.browserProject(account,scope,lease.id))
      throw new Problem(403,'Sign in again to open a browser project.');
    return {projectId:lease.id,href:'/p/'+lease.id+'/design/?mode=edit',expiresAt:lease.until,name:name.trim()};
  }catch(error){
    accounts.endBrowserProjects(account,scope,lease.id);
    await sweep();
    if(error.status)throw error;
    throw new Problem(400,'Studio could not restore the contents of this file.');
  }
}

export function requireReopenable(bytes){
  if(bytes.length<=browserUploadLimit){
    try{gunzipSync(bytes,{maxOutputLength:inflatedLimit});return;}catch{}
  }
  throw new Problem(413,'This project exceeds the browser vault limit. Download its full editable file from the project menu.');
}
