import { after } from 'next/server';
import { memoryConfigs, streamWaterfall } from '@/lib/ai/providers';
import { createSupabase } from '@/lib/supabase/server';
import { liveTurnHandler } from '@/lib/voice/live-turn-handler';

export const runtime='nodejs';
export const maxDuration=45;
const deadline=()=>AbortSignal.timeout(5_000);

export const POST=liveTurnHandler({
  env:process.env,
  after,
  connect:async()=>{
    const db=await createSupabase();
    if (!db) return null;
    const {data,error}=await db.auth.getClaims();
    const owner=data?.claims.sub;
    if (error||typeof owner!=='string'||!owner) return null;
    const extraction=memoryConfigs(process.env);
    return {
      begin:async args=>{
        const {data,error}=await db.rpc('begin_voice_chat',args).abortSignal(deadline());
        if (error) throw error;
        return data;
      },
      finish:async args=>{
        const {data,error}=await db.rpc('finish_voice_chat',args).abortSignal(deadline());
        if (error) throw error;
        return data;
      },
      ...(extraction.status==='ok' ? {memory:{
        capture:async()=>{
          const signal=deadline();
          const [hot,profile]=await Promise.all([
            db.rpc('get_hot_memory').abortSignal(signal),
            db.from('user_profiles').select('preferred_language').eq('user_id',owner).abortSignal(signal).maybeSingle(),
          ]);
          const language=profile.data?.preferred_language;
          if (hot.error || !hot.data?.revision || profile.error || (language!=='ar'&&language!=='en')) return null;
          return {hotMemory:hot.data,language};
        },
        model:async({system,prompt,signal})=>{
          let text='';
          for await (const event of streamWaterfall(extraction.configs,system,[{role:'user',content:prompt}],signal ?? AbortSignal.timeout(14_000))) {
            if (event.type==='delta') {text+=event.text;if (text.length>18_000) return '';}
          }
          return text;
        },
        apply:async args=>{await db.rpc('apply_memory',args).abortSignal(deadline());},
      }} : {}),
    };
  },
});
