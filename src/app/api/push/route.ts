import { pulseUserApi } from '@/lib/pulse/handlers';

export const runtime = 'nodejs';
export const GET = pulseUserApi.status;
export const POST = pulseUserApi.subscribe;
export const DELETE = pulseUserApi.unsubscribe;
