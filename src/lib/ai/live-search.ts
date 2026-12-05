const englishExplicit=/\b(?:(?:search|browse|check|look (?:it )?up)(?:\s+on)?\s+(?:the\s+)?(?:web|internet|online|google)|(?:search|check)\s+online|(?:google|look up)\s+(?:it|this|that|for me))\b/i;
const englishCurrent=/\b(?:latest|current|today(?:'s)?|tonight|this (?:week|month|year)|right now|at the moment|yesterday|last night|live|recent)\b/i;
const englishSubject=/\b(?:news|headlines?|weather|forecast|temperature|stocks?|shares?|crypto|bitcoin|exchange rate|prices?|scores?|results?|match|game|elections?|president|prime minister|ceo|release|version|hours|traffic|flights?)\b/i;
const englishTimeSensitive=/\b(?:what(?:'s| is) (?:the )?(?:weather|forecast|temperature|exchange rate)|what time is it|weather (?:in|for)|who(?: won|'s (?:the )?(?:president|prime minister|ceo)| is (?:the )?(?:president|prime minister|ceo))|(?:btc|bitcoin|dollar|gold) (?:price|rate))\b/i;
const englishAsk=/[?？]|\b(?:latest|current|what|which|where|when|who|how (?:much|many)|tell me|give me|show me|check|get me|any)\b/i;
const arabicExplicit=/(?:ابحث|بحث|دور|فتش|شوف|شيك)\s+(?:(?:لي|لنا|علي|عن|في|على)\s+){0,3}(?:النت|الانترنت|الويب|جوجل|غوغل|اونلاين)|(?:اعمل|سوي)\s+(?:بحث|سيرش)/u;
const arabicCurrent=/(?:الان|حاليا|النهارد[هة]|النهاردا|اليوم|الليله|امبارح|امس|دلوقتي|اخر|احدث|الجديد|مباشر|الاسبوع ده|هذه الساعه)/u;
const arabicSubject=/(?:اخبار|الطقس|الجو|درجه الحراره|البورصه|الاسهم|اسعار|سعر|السعر|الدولار|الذهب|نتيجه|النتيجه|ماتش|مباراه|الانتخابات|الرئيس|الزحمه|المواعيد|الرحلات)/u;
const arabicTimeSensitive=/(?:سعر (?:الدولار|اليورو|الذهب)|الطقس (?:في|ب)|الجو (?:عامل ايه|في)|(?:مين|من) (?:كسب|فاز)|(?:امتي|متي) (?:الماتش|المباراه))/u;

const normalizeArabic = (text:string) => text.normalize('NFKC').replace(/[\u064b-\u065f\u0670\u0640]/g,'')
  .replace(/[أإآٱ]/g,'ا').replace(/ة/g,'ه');
/** Conservative routing hint; the caller separately authorizes paid grounding. */
export function needsLiveSearch(text:string):boolean {
  const normalized=normalizeArabic(text).replace(/[’‘]/g,"'").replace(/\s+/g,' ');
  return englishExplicit.test(normalized) || englishTimeSensitive.test(normalized) ||
    (englishAsk.test(normalized) && englishCurrent.test(normalized) && englishSubject.test(normalized)) || arabicExplicit.test(normalized) ||
    arabicTimeSensitive.test(normalized) || (arabicCurrent.test(normalized) && arabicSubject.test(normalized));
}

export type Source = {title:string;url:string};

type WebGrounding = {groundingChunks?:{web?:{uri?:unknown;title?:unknown}}[];searchEntryPoint?:{renderedContent?:unknown}};

const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
function decodeEntities(value:string) {
  return value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi,(raw,key:string)=>{
    if (!key.startsWith('#')) return entities[key]??raw;
    const cp=key[1]?.toLowerCase()==='x'?parseInt(key.slice(2),16):Number(key.slice(1));
    return cp>0 && cp<=0x10ffff?String.fromCodePoint(cp):raw;
  });
}

// Render official suggestion links as plain anchors; never insert provider HTML/CSS or track clicks.
export function parseSearchSuggestions(html:unknown):Source[] {
  if(typeof html!=='string' || html.length>40_000) return [];
  const suggestions:Source[]=[];
  for (const a of html.matchAll(/<a\s+([^>]{0,4000})>([\s\S]{0,1000}?)<\/a>/gi)) {
    const href=/\bhref\s*=\s*(["'])(.*?)\1/i.exec(a[1])?.[2];
    const title=decodeEntities(a[2].replace(/<[^>]*>/g,'')).trim();
    if (!href || !title || title.length>200) continue;
    try {
      const u=new URL(decodeEntities(href));
      if(u.protocol==='https:' && !u.username && !u.password && (u.hostname==='google.com'||u.hostname.endsWith('.google.com')||u.hostname==='vertexaisearch.cloud.google.com') && !suggestions.some(s=>s.url===u.href)) suggestions.push({title,url:u.href});
    } catch { /* ignore links outside the approved hosts */ }
    if(suggestions.length===5) break;
  }
  return suggestions;
}

export function collectWebSources(metadata:WebGrounding|undefined, sources:Map<string,Source>) {
  if (!Array.isArray(metadata?.groundingChunks)) return;
  for (const chunk of metadata.groundingChunks) {
    if (sources.size>=8) return;
    const {uri,title}=chunk?.web ?? {};
    if (typeof uri!=='string' || uri.length>4096 || !/^https:\/\//i.test(uri) || /[\x00-\x20\x7f\\]/.test(uri)) continue;
    try {
      const url=new URL(uri);
      if (url.protocol!=='https:' || url.username || url.password || sources.has(url.href)) continue;
      const label=typeof title==='string'?title.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,200):'';
      sources.set(url.href,{title:label || url.hostname,url:uri});
    } catch { /* malformed links are not grounding evidence */ }
  }
}