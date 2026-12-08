import { createSupabase } from '@/lib/supabase/server';
import { liveActionHandler,tasksHandlers,taskSession } from './task-handlers';

const resolveTaskSession=async()=>taskSession(await createSupabase());

export const tasks=tasksHandlers(resolveTaskSession,process.env.MARED_APP_URL);
export const liveAction=liveActionHandler(resolveTaskSession,process.env.MARED_APP_URL);
