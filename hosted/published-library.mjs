import {mkdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Problem} from './accounts.mjs';

const root='/api/published-library/';
const publicOwner='studio-published';
const componentLimit=512*1024;

// A publication is kept apart from every account and project database.
export function openPublishedLibrary({data,serveComponentCatalogue,openAssemblyLibrary,assemblyLimit,readBody,checkSpace,projectPublicGeometry}){
  const folder=join(data,'published-library');
  mkdirSync(folder,{recursive:true,mode:0o700});
  const database=new DatabaseSync(join(folder,'assemblies.sqlite'));
  const assemblies=openAssemblyLibrary(database);
  const projected=new Map();
  async function native(operation,url,method='GET',body){
    const headers=body?{'Content-Type':'application/json'}:undefined;
    if(operation==='components'){
      const destination=new URL('/components/catalogue.json',url);
      return serveComponentCatalogue(new Request(destination,{method,headers,body}),
        {directory:folder,editable:method==='POST',maxBodyBytes:componentLimit});
    }
    return assemblies(new Request(url,{method,headers,body}),publicOwner);
  }
  async function refresh(operation,url){
    const source=await native(operation,new URL(root+operation,url));
    if(!source.ok)throw new Problem(503,'The published library is temporarily unavailable.');
    const data=await source.json(),images=new Map(),key=operation==='components'?'entries':'assemblies';
    const entries=data[key].map(row=>{
      const {illustration,...fields}=row;
      if(!illustration?.data)return fields;
      const bytes=Buffer.from(illustration.data,'base64');
      const digest=createHash('sha256').update(bytes).digest('hex');
      images.set(row.id,{bytes,digest});
      const query=new URLSearchParams({image:row.id,v:digest});
      return {...fields,illustration:{mime:'image/jpeg',alt:illustration.alt,url:root+operation+'?'+query}};
    });
    if(operation==='components'){
      const rows=entries.filter(row=>/^custom-[a-f0-9-]{36}$/i.test(row.id)).map(({illustration,...definition})=>definition);
      const temporary=join(folder,'.components-'+randomUUID()+'.tmp');
      try{
        writeFileSync(temporary,JSON.stringify({entries:rows}),{flag:'wx',mode:0o600});
        renameSync(temporary,join(folder,'components.json'));
      }catch(error){
        try{unlinkSync(temporary);}catch{}
        throw error;
      }
    }
    const current={body:{...data,[key]:entries},images};
    projected.set(operation,current);
    return current;
  }
  return {
    initialize:origin=>refresh('components',origin),
    close:()=>database.close(),
    async handle(request,url,canPublish){
      const operation=url.pathname.startsWith(root)?url.pathname.slice(root.length):'';
      if(!operation)return null;
      const method=request.method,reading=method==='GET'||method==='HEAD';
      if(operation==='capabilities'){
        if(!reading)throw new Problem(405,'Open the publication settings to check access.');
        return Response.json({canPublish:canPublish()});
      }
      if(!['components','assemblies'].includes(operation))throw new Problem(404,'Published library page unavailable.');
      if(!reading&&method!=='POST')throw new Problem(405,'Use the library publishing form.');
      let body;
      if(!reading){
        if(!canPublish())throw new Problem(403,'An administrator must publish shared library entries.');
        if(!request.headers['content-type']?.startsWith('application/json'))throw new Problem(415,'Send a library entry as JSON.');
        const limit=operation==='components'?componentLimit:assemblyLimit;
        body=await readBody(request,limit);
        if(!canPublish())throw new Problem(403,'Your publishing access changed. Sign in again.');
        checkSpace(data,'new',false,body.length);
        let input;
        try{input=JSON.parse(body);}
        catch{throw new Problem(400,'This library entry is unreadable.');}
        if(operation==='components'){
          if(input?.action!=='catalogueCreate'&&!/^custom-[a-f0-9-]{36}$/i.test(input?.id||''))
            throw new Problem(409,'Choose a previously published component, or publish a new one.');
        }else{
          if(input?.assembly?.sources?.length)
            throw new Problem(400,'Publish the illustration and explicitly selected geometry. Keep source files in the private project.');
          if(input?.assembly?.geometry){
            if(!projectPublicGeometry)throw new Problem(503,'Publishing geometry is unavailable in this Studio version.');
            try{input.assembly.geometry=projectPublicGeometry(input.assembly.geometry);}
            catch(error){throw new Problem(400,error.message);}
            body=Buffer.from(JSON.stringify(input));
          }
        }
      }
      if(!reading){
        const saved=await native(operation,url,'POST',body);
        if(saved.ok)await refresh(operation,url);
        return saved;
      }
      const {body:entries,images}=projected.get(operation)||await refresh(operation,url);
      if(url.searchParams.has('image')){
        const image=images.get(url.searchParams.get('image')),version=url.searchParams.get('v');
        if(!image||version!==image.digest)throw new Problem(404,'This library illustration is unavailable.');
        return new Response(method==='HEAD'?null:image.bytes,{headers:{
          'Content-Type':'image/jpeg','Content-Length':String(image.bytes.length),
          'Cache-Control':'public, max-age=31536000, immutable','ETag':'"'+image.digest+'"'
        }});
      }
      // Published assembly source attachments are intentionally unavailable.
      if(url.searchParams.has('assembly')||url.searchParams.has('source'))throw new Problem(404,'No public source attachment is available.');
      return Response.json(operation==='components'?{...entries,editable:canPublish()}:entries);
    }
  };
}
