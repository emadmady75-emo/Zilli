import type { Message } from '../supabase/types';

export type MessageCursor = Pick<Message,'created_at'|'id'>;
export type MessagePage = { messages: Message[]; nextCursor: MessageCursor | null };
type Timeline = MessagePage & { loaded: boolean };

export const emptyTimeline: Timeline = { messages: [], nextCursor: null, loaded: false };

function compareMessages(a: MessageCursor, b: MessageCursor) {
  const byTime=Date.parse(a.created_at)-Date.parse(b.created_at);
  if (byTime) return byTime;
  // Date truncates PostgreSQL's fractional seconds to milliseconds.
  const fraction=(stamp: string)=>(/\.(\d+)/.exec(stamp)?.[1]??'').padEnd(6,'0');
  const af=fraction(a.created_at), bf=fraction(b.created_at);
  if (af!==bf) return af<bf?-1:1;
  return a.id<b.id?-1:a.id>b.id?1:0;
}

export function mergeMessages(current: Message[], incoming: Message[]) {
  const known=new Set(current.map(message=>message.id));
  const added=incoming.filter(message=>{
    if (known.has(message.id)) return false;
    known.add(message.id);
    return true;
  });
  return added.length?[...current,...added].sort(compareMessages):current;
}

export function receiveLatest(current: Timeline, page: MessagePage): Timeline {
  return {
    messages:mergeMessages(current.messages,page.messages),
    nextCursor:current.loaded?current.nextCursor:page.nextCursor,
    loaded:true,
  };
}

export async function bridgeLatest(latest: MessagePage, knownHead: MessageCursor | null, read: (cursor: MessageCursor) => Promise<MessagePage>): Promise<MessagePage> {
  if (!knownHead || !latest.nextCursor || compareMessages(latest.nextCursor,knownHead)<=0) return latest;
  // A quiet tab can miss more than one page. Fill only the gap newer than its
  // last confirmed latest row; do not change the user's separate older cursor.
  const chunks=[latest.messages];
  let cursor: MessageCursor | null=latest.nextCursor;
  while (cursor && compareMessages(cursor,knownHead)>0) {
    const page=await read(cursor);
    chunks.push(page.messages.filter(message=>compareMessages(message,knownHead)>0));
    cursor=page.nextCursor;
  }
  return {...latest,messages:chunks.reverse().flat()};
}

export function receiveOlder(current: Timeline, cursor: MessageCursor, page: MessagePage): Timeline {
  if (current.nextCursor?.id!==cursor.id || current.nextCursor.created_at!==cursor.created_at) return current;
  return {...current,messages:mergeMessages(current.messages,page.messages),nextCursor:page.nextCursor};
}

export function messageDays(messages: Message[], language: string, timeZone?: string, now=new Date()) {
  if (!messages.length) return [];
  const keyFormat=new Intl.DateTimeFormat('en',{year:'numeric',month:'2-digit',day:'2-digit',timeZone});
  const labelFormat=new Intl.DateTimeFormat(language,{dateStyle:'long',timeZone});
  const key=(timestamp:Date)=>{
    const parts=keyFormat.formatToParts(timestamp);
    const part=(type: Intl.DateTimeFormatPartTypes)=>parts.find(p=>p.type===type)?.value??'';
    return `${part('year').padStart(4,'0')}-${part('month')}-${part('day')}`;
  };
  const today=key(now),prior=new Date(`${today}T00:00:00Z`);
  prior.setUTCDate(prior.getUTCDate()-1);
  const yesterday=prior.toISOString().slice(0,10),ar=language.startsWith('ar');
  let previous='';
  return messages.map(message=>{
    const timestamp=new Date(message.created_at),date=key(timestamp);
    const label=date===today?(ar?'اليوم':'Today'):date===yesterday?(ar?'أمس':'Yesterday'):labelFormat.format(timestamp);
    const day=date!==previous?{date,label}:null;
    previous=date;
    return {message,day};
  });
}
