import { webcrypto } from 'node:crypto';
import { findVoicePreset } from '../voice/voices.ts';
import { spaceColors, spaceIcons } from '../spaces/contracts.ts';

export const maxSoulFile=48*1024*1024;
const maxPlaintext=36*1024*1024-4096;
const kdf={name:'PBKDF2',hash:'SHA-256',iterations:600_000} as const;
const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
const aad=encoder.encode('Zilli.soul/1/PBKDF2-SHA256/600000/AES-256-GCM');
export const validPassphrase=(value:unknown):value is string=>typeof value==='string' && [...value].length>=6 && value.length<=256 && value.trim().length>0;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const timestamp=(value:unknown)=>typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const uuid=(value:unknown)=>typeof value==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const text=(v:unknown,n:number,min=0)=>typeof v==='string'&&v.length<=n&&(min===0||v.trim().length>=min)&&!v.includes('\0');
const inSet=(v:unknown,...values:string[])=>typeof v==='string'&&values.includes(v);
const preferences=(v:unknown)=>Array.isArray(v)&&v.length<=100&&v.every(x=>text(x,500));
const ownRow=(v:unknown):v is Record<string,unknown>=>object(v) && uuid(v.id) && timestamp(v.created_at) && !Object.hasOwn(v,'user_id');
const rows=(v:unknown,max:number,accept:(item:Record<string,unknown>)=>boolean)=>{
  if(!Array.isArray(v)||v.length>max) return false;
  const seen=new Set<unknown>();
  return v.every(x=>{if(!ownRow(x)||seen.has(x.id)||!accept(x))return false;seen.add(x.id);return true;});
};
function validPayload(value:unknown):value is {schemaVersion:1;app:'Zilli';exportedAt:string;data:Record<string,unknown>} {
  if(!object(value)||value.schemaVersion!==1||value.app!=='Zilli'||!timestamp(value.exportedAt)||!object(value.data))return false;
  const {profilePrefs:p,companion_settings:c,identity_profile:i,open_loops:o,blind_spots:b,secrets_vault:v,messages:m}=value.data;
  return object(p)&&text(p.nickname,120,1)&&inSet(p.preferred_language,'ar','en')&&inSet(p.preferred_theme,'light','dark')&&inSet(p.user_gender,'male','female')
    &&object(c)&&text(c.companion_name,120,1)&&inSet(c.companion_gender,'male','female')&&inSet(c.avatar_preset,...(c.companion_gender==='male'?['mared_classic','mared_echo']:['nour_classic','nour_echo']))&&inSet(c.aura_color,'#6366F1','#10B981','#F59E0B','#F43F5E')&&timestamp(c.updated_at)
    &&(c.voice_preset==null||!!findVoicePreset(c.companion_gender==='male'?'male':'female',c.voice_preset))
    &&(c.surprise_voice_notes===undefined||typeof c.surprise_voice_notes==='boolean')
    &&object(i)&&text(i.bio_summary,24_000)&&text(i.vibe_style,4_000)&&inSet(i.life_pace,'calm','balanced','fast')&&object(i.core_traits)&&preferences(i.preferences)&&timestamp(i.updated_at)
    &&rows(o,100_000,r=>text(r.topic,24_000,1)&&(r.context===null||text(r.context,24_000))&&inSet(r.status,'open','resolved')&&(r.follow_up_at===null||timestamp(r.follow_up_at))&&timestamp(r.updated_at))
    &&rows(b,100_000,r=>text(r.area,24_000,1)&&Number.isInteger(r.priority)&&Number(r.priority)>0&&Number(r.priority)<=2147483647&&typeof r.resolved==='boolean')
    &&rows(v,100_000,r=>text(r.title,24_000,1)&&text(r.content,100_000,1)&&preferences(r.tags))
    &&Array.isArray(m)&&rows(m,200_000,r=>inSet(r.role,'user','assistant')&&text(r.content,8000)&&[...(r.content as string)].length<=4000&&text(r.mood_tag,1000)
      &&validMessageMetadata(r)&&validAttachments(r.attachments)
      &&(!!(r.content as string).trim()||(r.role==='user'&&r.content===''&&Array.isArray(r.attachments)&&r.attachments.length>0)))
    &&validSpacePayload(value.data,m);
}

function validSpacePayload(data:Record<string,unknown>,messages:Record<string,unknown>[]) {
  const hasSpaces=Object.hasOwn(data,'spaces')||Object.hasOwn(data,'space_tasks');
  if(!hasSpaces)return messages.every(m=>m.space_id==null);
  const bounded=(v:unknown,max:number,min=0)=>text(v,max*2,min)&&[...(v as string)].length<=max;
  const spaceIds=new Set<string>();
  if(!rows(data.spaces,200_000,s=>{
    if(!bounded(s.title,80,1)||(s.goal!==null&&!bounded(s.goal,280))||!inSet(s.icon,...spaceIcons)||!inSet(s.color,...spaceColors)
      ||typeof s.is_archived!=='boolean'||!timestamp(s.updated_at))return false;
    const id=(s.id as string).toLowerCase();
    if(spaceIds.has(id))return false;
    spaceIds.add(id);
    return true;
  }))return false;
  const scopes=new Map<string,unknown>();
  for(const message of messages){
    const id=(message.id as string).toLowerCase();
    const scope=message.space_id;
    if(scopes.has(id)||(scope!=null&&(!uuid(scope)||!spaceIds.has((scope as string).toLowerCase()))))return false;
    scopes.set(id,scope==null?null:(scope as string).toLowerCase());
  }
  const taskIds=new Set<string>();
  return rows(data.space_tasks,200_000,t=>{
    const id=(t.id as string).toLowerCase();
    if(taskIds.has(id)||!uuid(t.space_id)||!bounded(t.title,400,1)||!inSet(t.status,'todo','done')
      ||(t.due_date!==null&&!bounded(t.due_date,64))||!timestamp(t.updated_at))return false;
    const scope=(t.space_id as string).toLowerCase();
    if(!spaceIds.has(scope)||(t.source_message_id!==null&&(!uuid(t.source_message_id)||scopes.get((t.source_message_id as string).toLowerCase())!==scope)))return false;
    taskIds.add(id);
    return true;
  });
}

function validMessageMetadata(row:Record<string,unknown>) {
  if(row.voice_note!==undefined&&typeof row.voice_note!=='boolean')return false;
  const value=row.search_sources;
  if(value===undefined)return true;
  if(!Array.isArray(value)||value.length>14)return false;
  if(value.length&&(row.role!=='assistant'||row.voice_note===true))return false;
  return value.every(source=>{
    if(!object(source)||Object.keys(source).length!==2||typeof source.title!=='string'||typeof source.url!=='string')return false;
    return source.title.trim().length>0&&[...source.title].length<=256&&!/[\u0000-\u001f\u007f-\u009f]/.test(source.title)
      &&[...source.url].length<=1024&&!/[\s\u0000-\u001f\u007f-\u009f\\]/.test(source.url)
      &&/^https:\/\/[a-z0-9][-a-z0-9.]*[a-z0-9.](?:[/?#]|$)/i.test(source.url);
  });
}

function validAttachments(value:unknown) {
  if(value===undefined)return true;
  if(!Array.isArray(value)||value.length>3)return false;
  const seen=new Set<unknown>();
  return value.every(item=>{
    if(!object(item)||Object.keys(item).length!==6||!uuid(item.id)||seen.has(item.id)||!text(item.name,360,1)
      ||!inSet(item.mimeType,'image/png','image/jpeg','image/webp','application/pdf','text/plain','text/markdown','text/csv','application/json')
      ||!Number.isInteger(item.size)||Number(item.size)<1||Number(item.size)>10*1024*1024||typeof item.storagePath!=='string')return false;
    const parts=item.storagePath.split('/');
    if(parts.length!==2||!uuid(parts[0])||parts[1].split('.')[0]!==item.id||!/^[0-9a-f-]{36}\.[a-z0-9]{1,12}$/.test(parts[1])||item.url!==`/api/uploads/${item.storagePath}`)return false;
    seen.add(item.id);return true;
  });
}

async function derive(passphrase:string,salt:Uint8Array<ArrayBuffer>,usage:'encrypt'|'decrypt') {
  if(!validPassphrase(passphrase))throw new Error('Invalid passphrase');
  const material=await webcrypto.subtle.importKey('raw',encoder.encode(passphrase),'PBKDF2',false,['deriveKey']);
  return webcrypto.subtle.deriveKey({name:kdf.name,hash:kdf.hash,salt,iterations:kdf.iterations},material,{name:'AES-GCM',length:256},false,[usage]);
}
export async function encryptSoul(payload:unknown,passphrase:string) {
  if(!validPayload(payload))throw new Error('Invalid Soul data');
  const clear=encoder.encode(JSON.stringify(payload));
  if(clear.length>maxPlaintext)throw new RangeError('Soul is too large');
  const salt=webcrypto.getRandomValues(new Uint8Array(16));
  const iv=webcrypto.getRandomValues(new Uint8Array(12));
  try {
    const cipher=await webcrypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad,tagLength:128},await derive(passphrase,salt,'encrypt'),clear);
    return JSON.stringify({version:1,kdf,salt:Buffer.from(salt).toString('base64url'),iv:Buffer.from(iv).toString('base64url'),ciphertext:Buffer.from(cipher).toString('base64url')});
  } finally {clear.fill(0);}
}
function decode(value:unknown,size?:number) {
  if(typeof value!=='string'||!value.length||(size!==undefined&&value.length!==Math.ceil(size*4/3))||/[^A-Za-z0-9_-]/.test(value))throw new Error('Invalid Soul envelope');
  const bytes=Buffer.from(value,'base64url');
  if((size!==undefined&&bytes.length!==size)||bytes.toString('base64url')!==value)throw new Error('Invalid Soul envelope');
  return Uint8Array.from(bytes);
}
export async function decryptSoul(file:string,passphrase:string) {
  if(typeof file!=='string'||Buffer.byteLength(file)>maxSoulFile)throw new RangeError('Soul is too large');
  const envelope:unknown=JSON.parse(file);
  if(!object(envelope)||envelope.version!==1||!object(envelope.kdf)||envelope.kdf.name!==kdf.name||envelope.kdf.hash!==kdf.hash||envelope.kdf.iterations!==kdf.iterations)throw new Error('Unsupported Soul version');
  const salt=decode(envelope.salt,16),iv=decode(envelope.iv,12),ciphertext=decode(envelope.ciphertext);
  if(ciphertext.length<=16||ciphertext.length>maxPlaintext+16)throw new Error('Invalid Soul ciphertext');
  const clear=new Uint8Array(await webcrypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad,tagLength:128},await derive(passphrase,salt,'decrypt'),ciphertext));
  try {
    const value:unknown=JSON.parse(decoder.decode(clear));
    if(!validPayload(value))throw new Error('Invalid Soul data');
    return value;
  } finally {clear.fill(0);}
}
