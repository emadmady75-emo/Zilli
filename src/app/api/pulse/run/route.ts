import { pulseServiceStore } from '@/lib/pulse/db';
import { pulseCron } from '@/lib/pulse/http';
import { createPushSender } from '@/lib/pulse/sender';
import { readVapid } from '@/lib/pulse/transport';

export const runtime = 'nodejs';
export const maxDuration = 60;
const run = pulseCron({secret:()=>process.env.CRON_SECRET,vapid:()=>readVapid(process.env),store:pulseServiceStore,sender:createPushSender});
export const GET = run;
export const POST = run;
