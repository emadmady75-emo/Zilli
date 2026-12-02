import 'server-only';
import { createSupabase } from '@/lib/supabase/server';
import { createLiveTokenHandler, mintGeminiLiveToken } from '@/lib/voice/live-token';

export const runtime = 'nodejs';
export const POST = createLiveTokenHandler({createDb:createSupabase, mint:mintGeminiLiveToken});
