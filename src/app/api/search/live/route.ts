import { voiceOwner } from '@/lib/voice/auth';
import { createLiveSearchHandler } from './handler';

export const runtime='nodejs';
export const POST=createLiveSearchHandler({owner:voiceOwner,env:process.env});
