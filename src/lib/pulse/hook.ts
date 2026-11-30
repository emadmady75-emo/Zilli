import type { HotMemory } from '../memory/types.ts';

export type PulseLanguage = 'ar' | 'en';
export type PulseHook = { kind: 'open_loop' | 'check_in'; text: string };

const checkIns = {
  en: { calm: 'No rush. Want a quiet minute to check in?', fast: 'Got a minute for a quick check-in?', balanced: 'How are things going today?' },
  ar: { calm: 'من غير استعجال. ناخد دقيقة هادية نطمن فيها؟', fast: 'عندنا دقيقة نطمن على الأخبار بسرعة؟', balanced: 'الدنيا ماشية إزاي النهارده؟' },
};

/** Bounded, client-visible conversation copy; never use for an OS notification. */
export function makePulseHook(memory: Pick<HotMemory, 'open_loops' | 'life_pace'> | null, language: PulseLanguage): PulseHook {
  for (const loop of memory?.open_loops ?? []) {
    if (typeof loop?.topic !== 'string') continue;
    const topic = [...loop.topic.replace(/\s+/gu,' ').replace(/\p{C}/gu,'').trim()].slice(0, 120).join('');
    if (!topic) continue;
    return { kind:'open_loop', text:language==='ar' ? `فيه موضوع لسه مفتوح: «${topic}». نرجع له؟` : `One thing we left open: “${topic}”. Want to pick it back up?` };
  }
  const pace = memory?.life_pace === 'calm' || memory?.life_pace === 'fast' ? memory.life_pace : 'balanced';
  return { kind:'check_in', text:checkIns[language][pace] };
}
