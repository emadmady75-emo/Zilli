const textFields=['mode','content','messageId','retryMessageId','replyToMessageId','timezone','timeZone','clientIsoTime','channel','callId','spaceId'] as const;
type ChatBody=Partial<Record<(typeof textFields)[number] | 'voiceNote',unknown>>;
const fileLimit=10*1024*1024;
const fileCount=3;
class LimitExceeded extends Error {}

async function boundedPayload(request:Request,limit:number,type:string) {
  const declared=request.headers.get('content-length');
  if(declared!==null&&Number(declared)>limit)throw new LimitExceeded();
  const reader=request.body?.getReader();
  if(!reader)throw new Error('Missing request body');
  const chunks:Uint8Array<ArrayBuffer>[]=[];
  let total=0;
  try {
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>limit){void reader.cancel().catch(()=>{});throw new LimitExceeded();}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  return new Response(new Blob(chunks),{headers:{'Content-Type':type}});
}

export async function readChatRequest(request:Request):Promise<{body:ChatBody;files:File[]}|{status:number}> {
  const type=request.headers.get('content-type')??'';
  const mime=type.split(';',1)[0].trim().toLowerCase();
  if(mime!=='application/json'&&mime!=='multipart/form-data')return {status:415};
  try {
    const payload=await boundedPayload(request,mime==='application/json'?28_000:fileLimit*fileCount+65_536,type);
    if(mime==='application/json'){
      const body=await payload.json();
      return body&&typeof body==='object'&&!Array.isArray(body)?{body,files:[]}:{status:400};
    }
    const form=await payload.formData();
    const entries=form.getAll('files');
    if(entries.length>fileCount||!entries.every((entry):entry is File=>entry instanceof File))return {status:400};
    if(entries.some(file=>file.size>fileLimit))return {status:413};
    if(entries.some(file=>file.size===0))return {status:400};
    const body:ChatBody={};
    for(const name of textFields){
      const values=form.getAll(name);
      if(values.length>1||values.some(value=>typeof value!=='string'))return {status:400};
      if(values.length)body[name]=values[0];
    }
    return {body,files:entries};
  }catch(error){return {status:error instanceof LimitExceeded?413:400};}
}
