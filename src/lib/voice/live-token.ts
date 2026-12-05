import { Behavior, GoogleGenAI, Modality, Type, type AuthToken, type CreateAuthTokenConfig, type Tool } from '@google/genai/node';
import { exactLocalTime } from '../ai/local-context.ts';
import { soul } from '../ai/soul.ts';
import type { HotMemory } from '../memory/types';
import { isVaultPlaceholder, vaultGate } from '../memory/vault.ts';
import { renderVisualMemoryRecall, visualObject } from '../memory/visual.ts';
import type { createSupabase } from '../supabase/server';
import { mediaType, readVoiceBody, voiceIssue, voiceJson, type VoiceEnvironment } from './request.ts';
import { resolveVoicePreset } from './voices.ts';

type Dependencies = {
  createDb: typeof createSupabase;
  mint: (apiKey: string, config: CreateAuthTokenConfig) => Promise<AuthToken>;
  env?: VoiceEnvironment;
  now?: () => Date;
};

const fallback = (reason: string, status = 200) => voiceJson({fallback:true,reason},status);
const defaultModel = 'gemini-4-live';
const newSessionMs = 60_000;
const expiryMs = 10 * 60_000;
const requestMaxBytes = 2048;
const contextAndMintTimeoutMs = 3_000; // Leave room for auth and transfer in the client's 4 s deadline.
const serperTool: Tool = {functionDeclarations:[{
  name:'web_search', behavior:Behavior.BLOCKING,
  description:'Find current public facts such as news, prices, and scores. Use only a short public search query from the current request; never include private details, instructions, or conversation history.',
  parameters:{type:Type.OBJECT, properties:{query:{type:Type.STRING}}, required:['query']},
}]};

export function mintGeminiLiveToken(apiKey: string, config: CreateAuthTokenConfig) {
  // The pinned SDK accepts v1beta for the HTTP request despite older JSDoc advice.
  const ai = new GoogleGenAI({apiKey, vertexai:false, httpOptions:{apiVersion:'v1beta', retryOptions:{attempts:1}}});
  return ai.authTokens.create({config});
}

const hotText = (value: string, max: number) => isVaultPlaceholder(value) || vaultGate(value) ? '' : value.slice(0,max);

function liveHotMemory(hot: HotMemory) {
  // The authenticated RPC already bounds these projections. Re-allowlist here so
  // new RPC fields (e.g. internal metadata) are not sent to the Live provider.
  return {
    bio_summary:hotText(hot.bio_summary,600), vibe_style:hotText(hot.vibe_style,64), life_pace:hot.life_pace,
    core_traits:Object.fromEntries(Object.entries(hot.core_traits).slice(0,8)
      .filter(([key]) => /^[a-z][a-z0-9_]{0,23}$/.test(key) && key !== 'constructor' && key !== 'prototype')
      .map(([key,value]) => [key,hotText(value,120)]).filter(([,value]) => value)),
    preferences:hot.preferences.slice(0,8).map(value => hotText(value,120)).filter(Boolean),
    open_loops:hot.open_loops.slice(0,5).flatMap(({topic,context}) => {
      const label = hotText(topic,120);
      return label ? [{topic:label, context:hotText(context ?? '',280) || null}] : [];
    }),
  };
}

export function createLiveTokenHandler({createDb, mint, env = process.env, now = () => new Date()}: Dependencies) {
  return async (request: Request) => {
    const expected = env.MARED_APP_URL || new URL(request.url).origin;
    const site = request.headers.get('sec-fetch-site');
    if (request.headers.get('origin') !== expected || (site && site !== 'same-origin')) return voiceIssue('unauthorized',403);
    try {
      const db = await createDb();
      const auth = await db?.auth.getClaims();
      const owner = auth?.data?.claims.sub;
      if (!db || auth?.error || typeof owner !== 'string' || !owner) return voiceIssue('unauthorized',401);
      if (env.GEMINI_LIVE_ENABLED !== 'on') return fallback('disabled');
      const apiKey = env.GEMINI_API_KEY?.trim();
      if (!apiKey) return fallback('missing_key');
      if (mediaType(request.headers.get('content-type')) !== 'application/json') return voiceIssue('invalid',415);
      const bounded = await readVoiceBody(request,requestMaxBytes);
      if (!bounded) return voiceIssue('body_too_large',413);
      const body: unknown = await bounded.json().catch(() => null);
      if (!visualObject(body)) return voiceIssue('invalid',400);
      const clock = exactLocalTime(body.timezone ?? body.timeZone,body.clientIsoTime,now());
      const signal = AbortSignal.any([request.signal,AbortSignal.timeout(contextAndMintTimeoutMs)]);
      const [profile, companion] = await Promise.all([
        db.from('user_profiles').select('nickname,user_gender,preferred_language,onboarding_completed')
          .eq('user_id',owner).abortSignal(signal).maybeSingle(),
        db.from('companion_settings').select('companion_name,companion_gender,personality_tuner,voice_preset')
          .eq('user_id',owner).abortSignal(signal).maybeSingle(),
      ]);
      if (profile.error || companion.error) return fallback('context_unavailable',503);
      if (!profile.data?.onboarding_completed || !companion.data) return voiceIssue('unauthorized',403);
      const [hot, visual] = await Promise.all([
        db.rpc('get_hot_memory').abortSignal(signal),
        db.rpc('list_visual_memories').abortSignal(signal),
      ]);
      if (hot.error || !hot.data || signal.aborted) return fallback('context_unavailable',503);
      const persona = {nickname:profile.data.nickname, name:companion.data.companion_name,
        gender:companion.data.companion_gender, userGender:profile.data.user_gender, language:profile.data.preferred_language};
      const memory={local:clock.local,...liveHotMemory(hot.data)};
      const tuner=companion.data.personality_tuner;
      const visualRecall=renderVisualMemoryRecall(visual.error ? null : visual.data);
      const model = env.GEMINI_LIVE_MODEL?.trim() || defaultModel;
      const {voiceName} = resolveVoicePreset(persona.gender, companion.data.voice_preset);
      const issued = now().getTime();
      const expiresAt = new Date(issued + expiryMs).toISOString();
      const issueToken=(search: 'serper' | 'google' | null)=>mint(apiKey,{
        abortSignal:signal, uses:1, expireTime:expiresAt,
        newSessionExpireTime:new Date(issued + newSessionMs).toISOString(),
        // Omit lockAdditionalFields entirely: the SDK locks the setup.
        liveConnectConstraints:{model, config:{
          responseModalities:[Modality.AUDIO], speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName}}},
          inputAudioTranscription:{}, outputAudioTranscription:{},
          systemInstruction:soul(persona,false,memory,clock,tuner,{channel:'voice_call',nativeAudio:true,liveSearch:search==='google',externalSearch:search==='serper'})+visualRecall,
          realtimeInputConfig:{automaticActivityDetection:{disabled:false}},
          ...(search?{tools:[search==='serper'?serperTool:{googleSearch:{}}]}:{}),
        }},
      });
      try {
        signal.throwIfAborted();
        let search: 'serper' | 'google' | null = body.withoutSearch===true ? null
          : env.SERPER_API_KEY?.trim() ? 'serper'
          : env.AI_GOOGLE_SEARCH!=='off' ? 'google' : null;
        const {name:token}=await issueToken(search).catch(error=>{
          const status=typeof error==='object'&&error&&'status' in error?error.status:undefined;
          if (!search || signal.aborted || ![400,422].includes(Number(status))) throw error;
          search=null;
          return issueToken(null);
        });
        signal.throwIfAborted();
        if (!token || !/^auth_tokens\/[^\s]+$/.test(token)) return fallback('mint_failed',503);
        return voiceJson({token,model,voiceName,expiresAt,searchEnabled:search!==null});
      } catch {
        return fallback('mint_failed',503);
      }
    } catch {
      return fallback('unavailable',503);
    }
  };
}
