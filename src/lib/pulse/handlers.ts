import { pulseSession } from './db';
import { pulseHttp } from './http';
import { readVapid } from './transport';

export const pulseUserApi = pulseHttp({session:pulseSession,vapid:()=>readVapid(process.env),origin:()=>process.env.MARED_APP_URL});
