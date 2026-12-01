import { voiceOwner } from '@/lib/voice/auth';
import { createTranscribeHandler } from '@/lib/voice/transcribe';

export const runtime = 'nodejs';
export const POST = createTranscribeHandler({owner:voiceOwner});
