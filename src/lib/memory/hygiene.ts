import { normalizeDigits, type Language } from '../preferences.ts';
import type { MemoryPatch } from './types.ts';

const proseScript={ar:/\p{Script=Arabic}/u,en:/\p{Script=Latin}/u};
const englishBioRecap=/\b(?:today(?:'s|’s)?|yesterday|tomorrow|tonight|(?:this|current|latest|last|our) (?:chat|conversation|turn|message|session)\b|asked (?:me |us )?about|we (?:talked|chatted) about|we discussed)\b/iu;
const arabicBioRecap=/(?<!\p{L})(?:النهارده|اليوم|امبارح|امس|بكره|غدا|دلوقتي|(?:هذه|هذي) (?:المحادثه|الدردشه|الرساله)|(?:المحادثه|الدردشه|الرساله) (?:دي|الحاليه|الاخيره)|(?:اتكلمنا|تكلمنا|تحدثنا|سال) عن)(?!\p{L})/u;
const dateNumbers=/(?<!\d)(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})(?!\d)/;
const monthsEn='jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const monthsAr='يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر|كانون الثاني|شباط|اذار|نيسان|ايار|حزيران|تموز|اب|ايلول|تشرين الاول|تشرين الثاني|كانون الاول';
const englishDate=new RegExp(`\\b(?:(?:${monthsEn})\\.? \\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)? (?:of )?(?:${monthsEn}))\\b`,'iu');
const arabicDate=new RegExp(`(?<![\\p{L}\\d])(?:\\d{1,2} (?:${monthsAr})|(?:${monthsAr}) \\d{1,2})(?![\\p{L}\\d])`,'u');

// Match lookup-shaped labels, not keywords appearing inside actual projects.
const passingLoopLabels=[
  /^(?:(?:check|follow|follow up on|discuss|read|look up|catch up on) )?(?:the )?(?:(?:latest|current|today's) (?:[\p{L}\d-]+ ){0,3})?(?:news(?: updates)?|headlines)(?: today)?$/iu,
  /^(?:(?:check|look up|what(?:'s| is)) )?(?:the )?(?:(?:today's|tomorrow's|current) )?(?:weather(?: forecast| update)?|temperature|forecast)(?: (?:in|for) [\p{L}\p{M} -]+| (?:today|tonight|tomorrow))?$/iu,
  /^(?:(?:find out|look up|check) )?(?:who (?:won|invented|discovered)\b|what(?:'s| is) the (?:capital|population|tallest|largest|longest)\b|(?:general knowledge|trivia)(?: question)?(?:\s*(?:[:—-]|$)))/iu,
  /^(?:(?:متابعه|معرفه|مراجعه|الاطلاع علي) )?(?:(?:اخر|احدث) (?:الاخبار|اخبار [\p{L} ]+)|الاخبار|اخبار اليوم|عناوين الاخبار)$/u,
  /^(?:(?:معرفه|متابعه|التحقق من) )?(?:(?:حاله|توقعات) )?(?:الطقس|الجو|درجه الحراره)(?: في [\p{L} ]+| (?:اليوم|النهارده|بكره|غدا)| عامل ايه)?$/u,
  /^(?:(?:معرفه|البحث عن) )?(?:(?:مين|من) (?:كسب|فاز|اخترع|اكتشف)(?!\p{L})|(?:ما (?:هي|هو) |ايه )?(?:عاصمه|عدد سكان) |(?:س[ؤو]ال (?:معلومات عامه|ثقافي)|معلومات عامه)(?:\s*(?:[:—-]|$)))/u,
];
const genericLoopLabel=/^(?:follow[- ]?up|continue (?:the )?discussion|check (?:for )?updates|متابعه|استكمال النقاش)$/iu;

function hygieneText(value:string):string {
  return normalizeDigits(value.replace(/[\u0640\u064b-\u065f\u0670]/g,'').replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه'));
}

function transientBio(value:string):boolean {
  const normalized=hygieneText(value);
  return englishBioRecap.test(normalized) || arabicBioRecap.test(normalized) || dateNumbers.test(normalized) ||
    englishDate.test(normalized) || arabicDate.test(normalized);
}

function loopLabel(value:string):string {
  return hygieneText(value).replace(/[‘’]/g,"'").replace(/[.!?؟…]+$/u,'').trim();
}

function passingLoop({topic,context}:NonNullable<MemoryPatch['open_loops']>[number]):boolean {
  const label=loopLabel(topic);
  return passingLoopLabels.some(pattern=>pattern.test(label)) ||
    (!!context && genericLoopLabel.test(label) && passingLoopLabels.some(pattern=>pattern.test(loopLabel(context))));
}

// This catches clear script mismatches, not same-script languages or unnatural phrasing.
function hasLocalizedProse(value:string,language:Language):boolean {
  let local=0,foreign=0,possibleNames=0;
  for (const [word] of value.matchAll(/\p{L}[\p{L}\p{M}\d]*/gu)) {
    if (proseScript[language].test(word)) local++;
    else {
      foreign++;
      if (language==='ar' && /^[a-z\d]+$/i.test(word) && /[A-Z]/.test(word)) possibleNames++;
    }
  }
  return local>0 && foreign-Math.min(possibleNames,3)<=local;
}

/** Content guards run only after schema validation, never on stored memory. */
export function filterExtractedMemory(patch:MemoryPatch,language?:Language):MemoryPatch|null {
  const localized=(value:string) => !language || hasLocalizedProse(value,language);
  if (patch.bio_summary && (!localized(patch.bio_summary) || transientBio(patch.bio_summary))) delete patch.bio_summary;
  if (patch.vibe_style && !localized(patch.vibe_style)) delete patch.vibe_style;
  if (patch.core_traits) {
    const traits=Object.entries(patch.core_traits).filter(([,value])=>localized(value));
    if (traits.length) patch.core_traits=Object.fromEntries(traits);
    else delete patch.core_traits;
  }
  if (patch.preferences) {
    patch.preferences=patch.preferences.filter(localized);
    if (!patch.preferences.length) delete patch.preferences;
  }
  if (patch.open_loops) {
    patch.open_loops=patch.open_loops.filter(loop=>localized(loop.topic) && !passingLoop(loop)).map(loop=>{
      if (loop.context && !localized(loop.context)) delete loop.context;
      return loop;
    });
    if (!patch.open_loops.length) delete patch.open_loops;
  }
  if (patch.blind_spots) {
    patch.blind_spots=patch.blind_spots.filter(spot=>localized(spot.area));
    if (!patch.blind_spots.length) delete patch.blind_spots;
  }
  return Object.keys(patch).length ? patch : null;
}
