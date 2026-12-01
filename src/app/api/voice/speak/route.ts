import { voiceOwner } from '@/lib/voice/auth';
import { createSpeakHandler } from '@/lib/voice/tts';

export const runtime = 'nodejs';
export const POST = createSpeakHandler({owner:voiceOwner});
