import { voiceOwner } from '@/lib/voice/auth';
import { createTranscribeHandler } from '@/lib/voice/transcribe';
import { createSupabase } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const POST = createTranscribeHandler({owner:voiceOwner,loadPersona:async (id,signal)=>{
  const db=await createSupabase();
  if (!db) return null;
  const [profile,companion]=await Promise.all([
    db.from('user_profiles').select('nickname,user_gender').eq('user_id',id).abortSignal(signal).maybeSingle(),
    db.from('companion_settings').select('companion_name,companion_gender').eq('user_id',id).abortSignal(signal).maybeSingle(),
  ]);
  if (!profile.data || !companion.data) return null;
  return {nickname:profile.data.nickname,userGender:profile.data.user_gender,
    companionName:companion.data.companion_name,companionGender:companion.data.companion_gender};
}});
