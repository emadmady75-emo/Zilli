import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabase } from '@/lib/supabase/server';
import type { Database } from '@/lib/supabase/types';
import { cookieNames } from '@/lib/preferences';
import { decryptSoul, encryptSoul, maxSoulFile, validPassphrase } from '@/lib/backup/soulCrypto';

type SoulDatabase=Database & {public:{Functions:{
  soul_export:{Args:{p_pin:string|null};Returns:{status:string;data?:Record<string,unknown>}};
  soul_import:{Args:{p_data:Record<string,unknown>;p_pin:string|null};Returns:string};
}}};
const privateHeaders={'Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff'};
const issue=(code:string,status:number)=>NextResponse.json({code},{status,headers:privateHeaders});
const busyOwners=new Set<string>();
const pinValid=(pin:unknown):pin is string=>typeof pin==='string'&&/^[0-9]{4}$/.test(pin);
const pinIssue=(status:string)=>status==='pin_required'?issue('pin_required',403):status==='blocked'?issue('pin_blocked',429):status==='invalid'?issue('pin_wrong',403):issue('failed',503);
class TooLarge extends Error {}
async function cappedBody(request:Request,max:number) {
  const declared=request.headers.get('content-length');
  if(declared!==null&&Number(declared)>max)throw new TooLarge();
  const reader=request.body?.getReader();
  if(!reader)throw new Error('Missing body');
  const parts:Uint8Array<ArrayBuffer>[]=[];
  let size=0;
  try {
    for(;;) {
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>max){void reader.cancel().catch(()=>{});throw new TooLarge();}
      parts.push(value);
    }
  } finally {reader.releaseLock();}
  return new Response(new Blob(parts),{headers:{'Content-Type':request.headers.get('content-type')??''}});
}

export function handleSoul(mode:'export'|'import') {
  return async (request:Request)=>{
    const origin=new URL(process.env.MARED_APP_URL||request.url).origin;
    if(request.headers.get('origin')!==origin||request.headers.get('sec-fetch-site')==='cross-site')return issue('forbidden',403);
    const client=await createSupabase();
    const claims=await client?.auth.getClaims();
    const uid=claims?.data?.claims.sub;
    if(!client||claims?.error||!uid)return issue('unauthorized',401);
    if(busyOwners.has(uid)||busyOwners.size>=2)return issue('busy',429);
    busyOwners.add(uid);
    try {
      const db=client as SupabaseClient<SoulDatabase>;
      if(mode==='export') {
        if(request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()!=='application/json') return issue('invalid',415);
        const body=await (await cappedBody(request,4096)).json();
        if(!validPassphrase(body?.passphrase)||!(body?.pin==null||pinValid(body.pin)))return issue('invalid',400);
        const {data,error}=await db.rpc('soul_export',{p_pin:body.pin??null});
        if(error||!data)return issue('failed',503);
        if(data.status!=='ok')return pinIssue(data.status);
        const now=new Date(), exportedAt=now.toISOString();
        const file=await encryptSoul({schemaVersion:1,exportedAt,app:'Zilli',data:data.data},body.passphrase);
        return new NextResponse(new Blob([file]),{headers:{...privateHeaders,'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="zilli-soul-${exportedAt.slice(0,10)}.soul"`}});
      }
      if(!request.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data;'))return issue('invalid',415);
      const form=await (await cappedBody(request,maxSoulFile+16_384)).formData();
      const file=form.get('file'), passphrase=form.get('passphrase'), pin=form.get('pin');
      if(form.get('confirm')!=='replace'||!(file instanceof File)||!validPassphrase(passphrase)||!(pin===null||pinValid(pin)))return issue('invalid',400);
      if(file.size>maxSoulFile)return issue('too_large',413);
      let backup;
      try {backup=await decryptSoul(await file.text(),passphrase);} catch {return issue('cannot_decrypt',422);}
      const {data,error}=await db.rpc('soul_import',{p_data:backup.data,p_pin:pin});
      if(error||!data)return issue('failed',503);
      if(data==='busy')return issue('busy',409);
      if(data!=='ok')return pinIssue(data);
      const profile=backup.data.profilePrefs as {preferred_language:'ar'|'en';preferred_theme:'light'|'dark'};
      const response=NextResponse.json({ok:true,language:profile.preferred_language,theme:profile.preferred_theme},{headers:privateHeaders});
      const opts={path:'/',sameSite:'lax' as const,maxAge:31536000,secure:origin.startsWith('https://')};
      response.cookies.set(cookieNames.language,profile.preferred_language,opts);
      response.cookies.set(cookieNames.theme,profile.preferred_theme,opts);
      return response;
    } catch(error) {
      if(error instanceof TooLarge||error instanceof RangeError)return issue('too_large',413);
      if(error instanceof SyntaxError||error instanceof TypeError)return issue('invalid',400);
      return issue('failed',503);
    } finally {busyOwners.delete(uid);}
  };
}
