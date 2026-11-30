import type { VaultRecallResult, VaultSaveResult } from './types.ts';

type Intent = 'save' | 'recall';
type Language = 'ar' | 'en';
export type VaultGateResult = { intent: 'save'; title: string; content: string }
  | { intent: 'recall'; query: string }
  | { intent: Intent; needsDetails: true };

export const vaultPlaceholders = {
  en: { user: '[Private vault request]', assistant: '[Private vault reply]' },
  ar: { user: '[طلب خاص بالخزنة]', assistant: '[رد خاص بالخزنة]' },
} as const;

// A command must start the message, with at most a polite prefix. These cues are
// deliberately finite. Never use a model to infer or broaden authorization.
const cues: readonly [Intent, RegExp][] = [
  ['save', /^(?:please[ \t]+)?(?:\/vault[ \t]+save|(?:save|store|remember)[ \t]+(?:in|to)[ \t]+(?:my[ \t]+|the[ \t]+)?vault)(?=$|[ \t:：])/i],
  ['recall', /^(?:please[ \t]+)?(?:\/vault[ \t]+recall|(?:recall|retrieve|get|show me)[ \t]+from[ \t]+(?:my[ \t]+|the[ \t]+)?vault)(?=$|[ \t:：])/i],
  ['save', /^(?:لو سمحت[ \t]+|من فضلك[ \t]+)?(?:[اأإ]حفظ|(?:[اأإ])?خز[ّ]?ن|سج[ّ]?ل)[ \t]+(?:في|جوه|داخل)[ \t]+(?:الخزانة|الخزنة|خزنتي|خزانتي)(?=$|[ \t:：])/u],
  ['recall', /^(?:لو سمحت[ \t]+|من فضلك[ \t]+)?(?:هات|جيب|طلع|طلّع|[اأإ]سترجع|فك[ّ]?رني)[ \t]+من[ \t]+(?:الخزانة|الخزنة|خزنتي|خزانتي)(?=$|[ \t:：])/u],
  ['save', /^(?:please[ \t]+)?(?:save this secret|keep this secret|store this secret)(?=$|[ \t:：])/i],
  ['save', /^(?:لو سمحت[ \t]+)?(?:[اأإ]حفظ السر ده|ده سر بينا|خليه في الخزنة)(?=$|[ \t:：])/u],
  ['recall', /^(?:please[ \t]+)?(?:remember my secret|open my vault)(?=$|[ \t:：])/i],
  ['recall', /^(?:فاكر السر اللي قولتلك عليه|افتح الخزنة|إفتح الخزنة)(?=$|[ \t:：؟])/u],
];
const disallowedTarget = /\b(?:do not|don['’]t|never|not actually|nothing|example|pretend)\b|(?:^|[\s،])(?:لا|مش|متعملش|ماتعملش|مثلا|مثلاً|كمثال)(?=$|[\s،])/iu;
const controls = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u;
const quotePairs: Record<string,string> = {'"':'"',"'":"'",'“':'”','‘':'’','«':'»','`':'`'};
function target(raw: string): string | null {
  const trimmed=raw.trim();
  const tail=quotePairs[trimmed[0]];
  if (tail && (trimmed.length<2 || !trimmed.endsWith(tail))) return null;
  const value=(tail ? trimmed.slice(1,-1) : trimmed).replace(/[ \t\r\n]+/g,' ').trim();
  if (value.length>240 || [...value].length>120 || controls.test(value) || /["“”«»`]/u.test(value)) return null;
  return value || null;
}

/** Positive intent only. An incomplete result is for local clarification, not an RPC. */
export function vaultGate(text: string): VaultGateResult | null {
  const input=text.trimStart();
  for (const [intent,cue] of cues) {
    const prefix=cue.exec(input);
    if (!prefix) continue;
    const rest=input.slice(prefix[0].length).replace(/^[ \t]*(?:[:：][ \t]*)?/, '');
    if (intent==='recall') {
      if (/^[?؟]$/u.test(rest.trim())) return {intent,needsDetails:true};
      if (disallowedTarget.test(rest) || /[\r\n?!؟]/u.test(rest.trimEnd())) return null;
      const query=target(rest);
      return query ? { intent, query } : { intent, needsDetails:true };
    }
    const split=rest.search(/[:：]/u);
    const label=split<0 ? rest : rest.slice(0,split);
    if (disallowedTarget.test(label) || /[\r\n?!؟]/u.test(label.trimEnd())) return null;
    const title=target(label);
    // Skip the command's separator and one formatting space, but preserve the value itself.
    const content=split<0 ? '' : rest.slice(split+1).replace(/^[ \t]/,'');
    if (!title || !content.trim() || content.length>6000 || [...content].length>3000 || /[\u0000\ud800-\udfff]/u.test(content)) {
      return { intent, needsDetails:true };
    }
    return { intent,title,content };
  }
  return null;
}

export function isVaultPlaceholder(text: string): boolean {
  const value=text.trim();
  return value===vaultPlaceholders.ar.user || value===vaultPlaceholders.ar.assistant ||
    value===vaultPlaceholders.en.user || value===vaultPlaceholders.en.assistant;
}

/** For the current owner response only. Persist vaultPlaceholders, never this string. */
export function vaultReply(intent: Intent, result: VaultSaveResult | VaultRecallResult | null, language: Language): string {
  const ar=language==='ar';
  if (result?.status==='found' && intent==='recall') return ar ? `لقيتها في الخزنة:\n${result.content}` : `I found it in your vault:\n${result.content}`;
  if (result?.status==='saved') return ar ? 'تمام، حفظتها في خزنتك.' : 'Got it. It’s saved in your vault.';
  if (result?.status==='exists') return ar ? 'العنوان ده موجود في الخزنة. اختار عنوان تاني عشان ما نغيّرش اللي محفوظ.' : 'That title is already in your vault. Use a different one to keep the original.';
  if (result?.status==='ambiguous') return ar ? 'في أكتر من نتيجة بالعنوان ده. جرّب المفتاح المحدد لو معاك.' : 'That title matches more than one entry. Try the entry’s exact key if you have it.';
  if (result?.status==='missing') return ar ? 'ملقتش حاجة بالعنوان أو المفتاح ده.' : 'I couldn’t find that exact title or key.';
  if (result?.status==='stale' || result?.status==='stale_turn') return ar ? 'الطلب ده انتهى. جرّب تبعته من جديد.' : 'That request expired. Please try it again.';
  return intent==='save'
    ? ar ? 'اكتب «احفظ في الخزنة: العنوان: المحتوى».' : 'Use “save to my vault: title: content”.'
    : ar ? 'اكتب «هات من الخزنة: العنوان أو المفتاح».' : 'Use “recall from my vault: title or key”.';
}
