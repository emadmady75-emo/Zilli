import { readFile, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
const existingTables=[
  'public.user_profiles','public.companion_settings','public.identity_profile','public.open_loops',
  'public.secrets_vault','public.blind_spots','public.messages',
  'mared_private.privacy_locks','mared_private.passkeys',
];
// No chat leases or passkey challenges are restored. Receipts follow their parent rows.
const memoryTables=['mared_private.memory_state','mared_private.memory_receipts'];
const pulseTables=['public.push_subscriptions','mared_private.pulse_deliveries','public.pulse_logs'];
const visualTables=['mared_private.visual_memories'];
const voiceTables=['mared_private.voice_calls','mared_private.voice_call_exchanges'];
const spaceTables=['public.spaces','public.space_tasks'];
const optionalGroups=[memoryTables,pulseTables,visualTables,voiceTables,spaceTables];
const tables=[...existingTables.filter(t=>t!=='public.messages'),spaceTables[0],'public.messages',spaceTables[1],...memoryTables,...pulseTables,...visualTables,...voiceTables];
export async function readSnapshot(path) {
  let file;
  try {file=await readFile(path,'utf8');} catch(e){if(e.code==='ENOENT')return null;throw e;}
  const data=JSON.parse(file);
  if(data.version!==1 || !data.tables || !existingTables.every(t=>Array.isArray(data.tables[t])) ||
    optionalGroups.some(group=>!group.every(t=>!Object.hasOwn(data.tables,t)) && !group.every(t=>Array.isArray(data.tables[t])))) {
    throw new Error('Invalid local JSON store; existing file was not changed.');
  }
  return data;
}
export async function restoreSnapshot(db,data) {
  let upgraded=optionalGroups.flat().some(t=>!Object.hasOwn(data.tables,t));
  const profiles=data.tables['public.user_profiles'].map(row=>{
    if (Object.hasOwn(row,'user_gender')) return row;
    upgraded=true;
    return {...row,user_gender:'male'};
  });
  const companionDefaults={personality_tuner:{mood:45,honesty:65,replyLength:45},reduced_motion:false,voice_preset:null,surprise_voice_notes:true};
  const companions=data.tables['public.companion_settings'].map(row=>{
    if (Object.keys(companionDefaults).every(key=>Object.hasOwn(row,key))) return row;
    upgraded=true;
    return {...companionDefaults,...row};
  });
  const messageDefaults={attachments:[],user_reaction:null,companion_reaction:null,reply_to_message_id:null,reply_to_preview:null,voice_note:false,search_sources:[],space_id:null};
  const messages=data.tables['public.messages'].map(row=>{
    if(Object.keys(messageDefaults).every(key=>Object.hasOwn(row,key))) return row;
    upgraded=true;
    return {...messageDefaults,...row};
  });
  const visual=(data.tables['mared_private.visual_memories']??[]).map(row=>{
    if(Object.hasOwn(row,'space_id'))return row;
    upgraded=true;
    return {...row,space_id:null};
  });
  await db.transaction(async tx=>{
    for(const t of tables) {
      const stored=data.tables[t]??[];
      // Restoring all messages in one statement lets the self-FK resolve forward references.
      const rows=t==='public.user_profiles'?profiles:t==='public.companion_settings'?companions:t==='public.messages'?messages:t==='mared_private.visual_memories'?visual:stored;
      if(rows.length) {
        const columns=t==='mared_private.visual_memories'?'id,user_id,message_id,attachment_id,kind,title,summary,created_at,space_id':null;
        await tx.query(`insert into ${t}${columns?`(${columns})`:''} select ${columns??'*'} from jsonb_populate_recordset(null::${t},$1::jsonb)`,[JSON.stringify(rows)]);
      }
    }
  });
  return upgraded;
}
export async function writeSnapshot(db,path) {
  const snap={version:1,tables:{}};
  await db.exec('reset role');
  try {
    const {rows:[row]}=await db.query(`select jsonb_build_object(${tables.map(t=>`'${t}',(select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) from ${t} r)`).join(',')}) as data`);
    snap.tables=row.data;
  } finally {await db.exec('set role authenticated');}
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const temp=`${path}.${randomUUID()}.tmp`;
  try {
    const fd=await open(temp,'wx',0o600);
    try {await fd.writeFile(JSON.stringify(snap));await fd.sync();} finally {await fd.close();}
    await rename(temp,path);
  } finally {await rm(temp,{force:true});}
}
