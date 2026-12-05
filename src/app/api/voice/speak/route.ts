import { createSupabase } from '@/lib/supabase/server';
import { voiceOwner } from '@/lib/voice/auth';
import { createSpeakHandler } from '@/lib/voice/tts';

export const runtime = 'nodejs';
export const POST = createSpeakHandler({owner:voiceOwner,readSettings:async (ownerId,signal) => {
  const db = await createSupabase();
  if (!db) return null;
  const {data,error} = await db.from('companion_settings').select('companion_gender,voice_preset')
    .eq('user_id',ownerId).abortSignal(signal).maybeSingle();
  return error ? null : data;
}});
