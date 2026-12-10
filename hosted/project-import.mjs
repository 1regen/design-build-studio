const MiB=1024*1024;
const maxProject=12*MiB;
const inflatedProject=32*MiB;
const maxLibrary=224*MiB;
const prefix='STUDIOFIELD1\n';
const encoder=new TextEncoder();

async function sha256(bytes){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    n=>n.toString(16).padStart(2,'0')).join('');
}
async function readInflated(blob){
  const stream=blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks=[];
  let size=0;
  try{
    for(;;){
      const {done,value}=await stream.read();
      if(done)break;
      size+=value.byteLength;
      if(size>inflatedProject)throw Error('This project exceeds the browser editor’s data limit.');
      chunks.push(value);
    }
    return new Blob(chunks).text();
  }finally{await stream.cancel();}
}

// The browser verifies the optional companion. The server imports the normal
// project payload against its own installed and checked library edition.
export async function projectUpload(file){
  if(!file?.size)throw Error('Choose an editable Studio project.');
  const start=prefix.length+4;
  const head=await file.slice(0,start).arrayBuffer();
  if(new TextDecoder().decode(head.slice(0,prefix.length))!==prefix){
    if(file.size>maxProject)throw Error('This project exceeds the browser editor’s data limit. Open it in Windows Studio.');
    return file;
  }
  if(head.byteLength!==start)throw Error('This Studio field package is incomplete.');
  const size=new DataView(head).getUint32(prefix.length,true);
  const end=start+size;
  if(size<1||size>maxProject||end>=file.size||file.size-end>maxLibrary)throw Error('This Studio field package is incomplete or too large.');
  const envelope=JSON.parse(await readInflated(file.slice(start,end)));
  const {archive}=envelope||{};
  const inventory=archive?.library;
  if(archive?.kind!=='project'||archive.projects?.length!==1||!inventory||
      !/^[a-f0-9]{64}$/.test(inventory.sha256)||!Number.isSafeInteger(inventory.files)||inventory.files<1||
      await sha256(encoder.encode(JSON.stringify(archive)))!==envelope.sha256)
    throw Error('This Studio field package did not pass its inventory check.');
  if(await sha256(await file.slice(end).arrayBuffer())!==inventory.sha256)
    throw Error('The included offline library did not pass its integrity check. Use the last good copy.');
  const {library,...editable}=archive;
  const body=JSON.stringify(editable);
  const record=JSON.stringify({sha256:await sha256(encoder.encode(body)),archive:editable});
  const compressed=new Blob([record]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(compressed).blob();
}
