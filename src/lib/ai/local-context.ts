export function localContext(candidate:unknown,now=new Date()) {
  let zone=typeof candidate==='string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(candidate)?candidate:'UTC';
  const options: Intl.DateTimeFormatOptions={year:'numeric',month:'2-digit',day:'2-digit',weekday:'long',hour:'2-digit',hourCycle:'h23'};
  let format:Intl.DateTimeFormat;
  try {format=new Intl.DateTimeFormat('en-US',{...options,timeZone:zone});}
  catch {zone='UTC';format=new Intl.DateTimeFormat('en-US',{...options,timeZone:zone});}
  const get=(key:Intl.DateTimeFormatPartTypes)=>parts.find(p=>p.type===key)?.value;
  const parts=format.formatToParts(now),hour=Number(get('hour'));
  return {date:`${get('year')}-${get('month')}-${get('day')}`,weekday:get('weekday'),daypart:hour<5?'late night':hour<12?'morning':hour<17?'afternoon':hour<22?'evening':'late night',zone};
}

export function exactLocalTime(candidate:unknown,clientIsoTime:unknown,now=new Date()) {
  let zone=typeof candidate==='string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(candidate)?candidate:'Africa/Cairo';
  try {new Intl.DateTimeFormat('en',{timeZone:zone});} catch {zone='Africa/Cairo';}
  const client=typeof clientIsoTime==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(clientIsoTime)?Date.parse(clientIsoTime):NaN;
  const at=Number.isFinite(client) && Math.abs(+now-client)<=120_000?new Date(client):now;
  const format=(locale:string)=>{
    const common={timeZone:zone} as const;
    const date=new Intl.DateTimeFormat(locale,{...common,weekday:'long',year:'numeric',month:'long',day:'numeric'}).format(at);
    const time=new Intl.DateTimeFormat(locale,{...common,hour:'numeric',minute:'2-digit',second:'2-digit',hour12:true}).format(at);
    return `${date}${locale==='en-US'?' at ':'، '}${time}`.replace(/[\u00a0\u202f]/g,' ');
  };
  return {zone,english:format('en-US'),arabic:format('ar-EG'),local:localContext(zone,at)};
}

// Mixed requests and explicit questions about other cities go to the model.
export function isLocalClockQuestion(text:string,zone:string) {
  const q=text.toLowerCase().normalize('NFKC').replace(/[أإآ]/g,'ا').replace(/[؟?!.,]/g,'').replace(/\s+/g,' ').trim();
  const local=/^(?:what(?:'s| is) (?:the (?:current )?time|today's date)|what time is it|what day is it|الساعة (?:كام|كم)|كام الساعة|النهارده (?:ايه|كام)|تاريخ النهارده)(?: (?:now|here|دلوقتي|عندي))?$/.test(q);
  return local || (zone.toLowerCase()==='africa/cairo' && /^(?:what time is it in cairo|what(?:'s| is) the (?:current )?time in cairo|الساعة (?:كام|كم)(?: دلوقتي)? (?:في القاهرة|بتوقيت القاهرة|في مصر))$/.test(q));
}
