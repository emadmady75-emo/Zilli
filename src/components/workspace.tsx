'use client';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, LockKeyhole, MessagesSquare, Mic, Paperclip, Phone, Settings2, Sparkles } from 'lucide-react';
import { directory } from '@/lib/preferences';
import type { CompanionWithPersonality } from '@/lib/personality';
import { isMood, type Mood } from '@/lib/ai/mood';
import { sseData } from '@/lib/ai/sse';
import { replyPacer } from '@/lib/ai/pacing';
import type { Source } from '@/lib/ai/live-search';
import { isVaultPlaceholder, vaultGate } from '@/lib/memory/vault';
import type { Copy } from '@/lib/i18n/translations';
import type { Message } from '@/lib/supabase/types';
import { bridgeLatest, emptyTimeline, mergeMessages, messageDays, receiveLatest, receiveOlder, type MessageCursor, type MessagePage } from '@/lib/timeline/messages';
import { Brand } from './brand';
import { auraStyle, CompanionStage } from './companion-stage';
import { PreferencesControls, useLanguage } from './language-provider';
import { PrivacyLockGate } from './privacy-lock-gate';
import { SettingsDrawer } from './settings-drawer';
import { MemoryMirror } from './memory-mirror';
import { LiveMessageMarkdown, MessageMarkdown } from './message-markdown';
import { ComposerField } from './composer-field';
import { attachmentCopy, AttachmentPreviews, MessageAttachments, type DraftAttachment } from './chat-attachments';
import { acceptsAttachment, ATTACHMENT_ACCEPT } from '@/lib/attachments/accept';
import { PinAttachments, useVisualMemories, VisualMemoryNotice } from './visual-memories';
import { VoiceCall } from './voice-call';
import { parseVoiceSummaryCard } from '@/lib/voice/summary-card';
import { messageListenText } from '@/lib/voice/listen-text';
import { resolveVoicePreset } from '@/lib/voice/voices';
import { chatRequest, requestUserReaction, type ChatSubmission } from '@/lib/timeline/chat-client';
import { messageCopyText } from '@/lib/timeline/message-copy';
import { isReaction, type Reaction } from '@/lib/timeline/reactions';
import { searchPlaceholders } from '@/lib/ai/quoted-message';
import { MessageActions, MessageReactionBadges, MessageReactionPicker, messageActionCopy } from './message-actions';
import { messageListenCopy, useMessageListen } from './message-listen';
import { chatQuoteCopy, MessageQuote, ReplyDraft } from './message-quote';
import { useVoiceNoteComposer, VoiceNoteRecordingBar, voiceNoteComposerCopy } from './voice-note-composer';
import { VoiceNotePlayer, voiceNoteBadge } from './voice-note-player';
import { SpaceCallNotice, SpaceContext, SpacesButton, SpacesDrawer, spacesCopy } from './spaces';
import { parseSpaceAction, SpaceActionReceipt, SpaceBoard, useSpaceTasks, type SpaceAction } from './space-board';
import { useSpaces, type SpacesState } from './spaces-state';
import './message-actions.css';

type SessionReply={sessionText?:string;sources?:Source[];suggestions?:Source[]};
type Event={type:'user';data:Message}|{type:'done';data:Message&SessionReply&{model?:string;provider?:string}}|{type:'reset';data:Record<string,never>}|{type:'mood';data:{mood:Mood}}|{type:'delta';data:{text:string}}|{type:'error';data:{code:string}}|{type:'reaction';data:{id:string;companion_reaction:Reaction}}|{type:'space_action';data:unknown};
type ActionReceipt={key:string;action:SpaceAction;messageId?:string};
type DraftQuote={id:string;role:Message['role'];preview:string};
const errors:Record<string,keyof Copy>={missing_key:'missingKey',invalid_config:'badAiConfig',provider_auth:'providerAuth',rate_limited:'providerBusy',busy:'chatBusy',storage_failed:'failed',vault_retry:'vaultRetry',search_quota:'searchQuota',search_unavailable:'searchUnavailable'};
const fileErrors={invalid_attachment:'invalid',attachment_too_large:'invalid',attachment_not_found:'missing',vision_unavailable:'vision',vault_attachment:'vault'} as const;
const feeling:Record<Mood,keyof Copy>={anchor:'calm',copilot:'focused',nudge:'spark',playful:'playful'};
const spaceUnavailable=Symbol('Space unavailable');

async function fetchMessagePage(spaceId:string,signal:AbortSignal,cursor?:MessageCursor):Promise<MessagePage> {
  const query=new URLSearchParams({spaceId});
  if(cursor){query.set('beforeAt',cursor.created_at);query.set('beforeId',cursor.id);}
  const response=await fetch(`/api/messages?${query}`,{signal,cache:'no-store'});
  if (spaceId!=='main'&&response.status===404) throw spaceUnavailable;
  if (!response.ok) throw new Error('Message page unavailable');
  return response.json();
}

type RoomSettings={saved:CompanionWithPersonality;onSave:(value:CompanionWithPersonality)=>void;hasPin:boolean;onPin:(value:boolean)=>void;lock:()=>void;biometrics:boolean;onBio:(value:boolean)=>void;providerLabel:string|null};

export function Workspace({ initialCompanion, hasPinInitially, hasBiometricsInitially, providerLabel }: { initialCompanion: CompanionWithPersonality; hasPinInitially: boolean; hasBiometricsInitially: boolean; providerLabel:string|null }) {
  const [hasPin,setHasPin] = useState(hasPinInitially);
  const [biometrics,setBiometrics] = useState(hasBiometricsInitially);
  const [locked,setLocked] = useState(hasPinInitially);
  const [companion,setCompanion] = useState(initialCompanion);
  return <PrivacyLockGate locked={locked} biometrics={biometrics} onUnlock={() => setLocked(false)}><UnlockedWorkspace providerLabel={providerLabel} saved={companion} onSave={setCompanion} hasPin={hasPin} biometrics={biometrics} onBio={setBiometrics} onPin={enabled => {setHasPin(enabled);if (!enabled) setBiometrics(false);}} lock={() => setLocked(true)}/></PrivacyLockGate>;
}
function UnlockedWorkspace(props:RoomSettings) {
  const workspace=useSpaces();
  const id=workspace.space?.id??'main';
  const lastRoom=useRef(id);
  useLayoutEffect(()=>{
    if(lastRoom.current===id)return;
    lastRoom.current=id;
    document.getElementById('room-title')?.focus({preventScroll:true});
  },[id]);
  // A room owns every timeline, draft, attachment, audio and in-flight chat state.
  // The companion preferences and device lock live above this keyed boundary.
  return <Room key={id} workspace={workspace} {...props}/>;
}
function Room({ saved, onSave, hasPin, onPin, lock, biometrics, onBio, providerLabel, workspace }:RoomSettings&{workspace:SpacesState}) {
  const { copy, language } = useLanguage();
  const {space, waiting:waitingForSpace, select:selectRoom, refresh:refreshSpaces}=workspace;
  const spaceId=space?.id??'main';
  const [boardOpen,setBoardOpen]=useState(false);
  const board=useSpaceTasks(space?.id??null);
  const refreshTasks=board.refresh;
  const [actionReceipts,setActionReceipts]=useState<ActionReceipt[]>([]);
  const seenActions=useRef(new Set<string>());
  const goMain=()=>{setCallNotice(false);selectRoom(null);};
  const [draft,setDraft] = useState(saved);
  const [settings,setSettings] = useState<'general' | 'privacy' | null>(null);
  const [mirror,setMirror] = useState(false);
  const [switcher,setSwitcher] = useState(false);
  const [callNotice,setCallNotice] = useState(false);
  // Files belong to this keyed room. The global Mirror only reads Main pins
  // when explicitly opened from a Space; it never receives project pins.
  const visualMemory=useVisualMemories(space?{spaceId:space.id}:waitingForSpace?null:'main');
  const mirrorMemory=useVisualMemories(space&&mirror?'main':null);
  const openVisualMemory=useCallback(()=>setMirror(true),[]);
  const [historyPage,setHistoryPage] = useState(emptyTimeline);
  const { messages,nextCursor } = historyPage;
  const [olderState,setOlderState] = useState<'idle'|'loading'|'error'>('idle');
  const [sessionReplies,setSessionReplies]=useState<Record<string,SessionReply>>({});
  const [lastModel,setLastModel]=useState<string>();
  const [state,setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry,setRetry] = useState(0);
  const [entry,setEntry] = useState('');
  const [composing,setComposing]=useState(false);
  const [files,setFiles]=useState<DraftAttachment[]>([]);
  const [dragging,setDragging]=useState(false);
  const dragDepth=useRef(0);
  const picker=useRef<HTMLInputElement>(null);
  const [fileError,setFileError]=useState<keyof typeof attachmentCopy.en>();
  const [reply,setReply]=useState('');
  const [phase,setPhase]=useState<'idle'|'thinking'|'speaking'>('idle');
  const [incoming,setIncoming]=useState<Mood>();
  const [chatError,setChatError]=useState<keyof Copy|'quoteUnavailable'>();
  const [compact,setCompact]=useState(true);
  const toggleStage=useCallback(()=>setCompact(value=>!value),[]);
  const [draftQuote,setDraftQuote]=useState<DraftQuote|null>(null);
  const [highlighted,setHighlighted]=useState<string|null>(null);
  const highlightTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const composer=useRef<HTMLTextAreaElement>(null);
  const micButton=useRef<HTMLButtonElement>(null);
  const [reactionPicker,setReactionPicker]=useState<string|null>(null);
  const [reactionError,setReactionError]=useState(false);
  const [reacting,setReacting]=useState<ReadonlySet<string>>(new Set());
  const reactionRequests=useRef(new Map<string,AbortController>());

  const frame = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const latestRequest=useRef<AbortController|null>(null);
  const knownHead=useRef<MessageCursor|null>(null);
  const olderRequest=useRef<AbortController|null>(null);
  const olderButton=useRef<HTMLButtonElement>(null);
  const anchor=useRef<{element:HTMLElement;top:number;restoreFocus:boolean}|null>(null);

  const active=useRef<AbortController|null>(null);
  const callEpoch=useRef(0);
  const [call,setCall]=useState<{epoch:number}|null>(null);
  const pending=phase!=='idle';
  const voiceBlocked=pending||!!(call||settings||mirror||switcher||callNotice)||state!=='ready';
  // The microphone starts a separate turn. The text, attachments and quote in the draft stay put.
  const voice=useVoiceNoteComposer(language,voiceBlocked,text=>{
    void generate({mode:'message',content:text,voiceNote:true});
  });
  const voiceCopy=voiceNoteComposerCopy[language];
  const voicePreset=resolveVoicePreset(saved.gender,saved.voicePreset).id;
  const listenBlocked=!!(call||settings||mirror||switcher||callNotice)||voice.recording;
  const {audio:listenAudio,state:listening,stop:stopListening,clear:clearListening,toggle:toggleListen}=useMessageListen(
    JSON.stringify([saved.nickname,saved.userGender,saved.name,saved.gender]),voicePreset,language,listenBlocked,
  );
  const openCall=useCallback(()=>{
    if(active.current)return;
    stopListening();
    if(spaceId!=='main')setCallNotice(true);
    else setCall({epoch:callEpoch.current});
  },[spaceId,stopListening]);
  const closeCall=useCallback(()=>setCall(null),[]);
  const failedSubmission=useRef<ChatSubmission|null>(null);
  const stick=useRef(true);
  const scrollExtent=useRef<number|null>(null);
  const autoEncounter=useRef(false);
  const stageMood=messages.findLast(m=>m.role==='assistant'&&m.mood_tag!=='call_summary')?.mood_tag?.replace(/^voice_/,'');
  const mood=incoming ?? (isMood(stageMood)?stageMood:undefined);
  const quoteNeedsText=!!draftQuote&&files.length>0&&!entry.trim();
  const canSend=(!!entry.trim()||files.length>0)&&!quoteNeedsText&&!pending&&!voice.recording&&state==='ready';
  const fileCopy=attachmentCopy[language];
  function stageFiles(incoming:File[]) {
    if(pending||voice.recording||state!=='ready'||!incoming.length)return;
    const normalized=incoming.map(file=>{
      if(file.name.includes('.'))return file;
      const extension=({'image/png':'png','image/jpeg':'jpg','image/webp':'webp'} as Record<string,string>)[file.type];
      return extension?new File([file],`screenshot.${extension}`,{type:file.type}):file;
    });
    const valid=normalized.filter(acceptsAttachment);
    const available=Math.max(0,3-files.length);
    setFileError(valid.length!==incoming.length||valid.length>available?'invalid':undefined);
    setFiles([...files,...valid.slice(0,available).map(file=>({key:crypto.randomUUID(),file}))]);
  }
  const thinking=copy[saved.gender==='female'?'thinkingFemale':'thinking'];
  const speaking=copy[saved.gender==='female'?'speakingFemale':'speaking'];
  const days=useMemo(()=>messageDays(messages,language),[messages,language]);
  const messageIndex=useMemo(()=>new Map(messages.map(message=>[message.id,message])),[messages]);
  const summaries=useMemo(()=>new Map(messages.filter(m=>m.role==='assistant'&&m.mood_tag==='call_summary')
    .map(m=>[m.id,parseVoiceSummaryCard(m.content)])),[messages]);
  const listenTexts=useMemo(()=>new Map(messages.filter(m=>m.role==='assistant')
    .map(m=>[m.id,messageListenText(m,sessionReplies[m.id]?.sessionText,summaries.get(m.id)??null)])),[messages,sessionReplies,summaries]);
  const copyTexts=useMemo(()=>new Map(messages.filter(m=>m.role==='assistant').map(m=>[m.id,messageCopyText(m,sessionReplies[m.id]?.sessionText)])),[messages,sessionReplies]);
  const quotePreviews=useMemo(()=>new Map(messages.map(message=>[message.id,quotePreview(message)])),[messages]);
  const clock=useMemo(()=>new Intl.DateTimeFormat(language,{hour:'numeric',minute:'2-digit'}),[language]);
  const sender=(role:Message['role'])=>role==='user'?copy.you:saved.name;
  const addMessage=useCallback((message:Message)=>{
    setHistoryPage(history=>({...history,messages:mergeMessages(history.messages,[message])}));
  },[]);
  const patchMessage=useCallback((id:string,fields:Partial<Pick<Message,'user_reaction'|'companion_reaction'>>)=>{
    setHistoryPage(history=>{
      const index=history.messages.findIndex(message=>message.id===id);
      if (index<0) return history;
      const messages=history.messages.slice();
      messages[index]={...messages[index],...fields};
      return {...history,messages};
    });
  },[]);
  const stopReactions=useCallback(()=>{
    for (const request of reactionRequests.current.values()) request.abort();
    reactionRequests.current.clear();
  },[]);
  async function reactTo(id:string,reaction:Reaction|null) {
    const requests=reactionRequests.current;
    if (requests.has(id)) return;
    const request=new AbortController();
    requests.set(id,request);setReacting(new Set(requests.keys()));setReactionError(false);
    try {
      const emoji=await requestUserReaction(id,reaction,request.signal);
      if (!request.signal.aborted) patchMessage(id,{user_reaction:emoji});
    } catch {if (!request.signal.aborted) setReactionError(true);}
    finally {
      if (requests.get(id)===request) {requests.delete(id);setReacting(new Set(requests.keys()));}
    }
  }
  useEffect(()=>{
    if (!reactionPicker) return;
    function dismiss(event:PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('.message-reaction-picker,.message-react-trigger')) setReactionPicker(null);
    }
    document.addEventListener('pointerdown',dismiss);
    return ()=>document.removeEventListener('pointerdown',dismiss);
  },[reactionPicker]);
  function changeQuote(quote:DraftQuote|null) {
    if (active.current||voice.recording) return;
    // A Retry button must never silently resend a quote the user just changed or removed.
    if (failedSubmission.current?.mode==='message'&&!failedSubmission.current.voiceNote) {failedSubmission.current=null;setChatError(undefined);setFileError(undefined);}
    setReactionPicker(null);setDraftQuote(quote);
    composer.current?.focus({preventScroll:true});
  }
  function jumpToQuote(id:string) {
    const room=timeline.current;
    const original=room?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!room||!original) return;
    const scrollTop=room.scrollTop+original.getBoundingClientRect().top-room.getBoundingClientRect().top-Math.max(0,(room.clientHeight-original.offsetHeight)/2);
    const reduced=draft.reducedMotion||matchMedia('(prefers-reduced-motion: reduce)').matches;
    stick.current=false;
    original.focus({preventScroll:true});
    room.scrollTo({top:scrollTop,behavior:reduced?'instant':'smooth'});
    clearTimeout(highlightTimer.current);
    setHighlighted(id);
    highlightTimer.current=setTimeout(()=>setHighlighted(null),1500);
  }
  const addVoiceMessages=useCallback((incoming:Message[])=>{
    if (!call||call.epoch!==callEpoch.current) return;
    setHistoryPage(history=>({...history,messages:mergeMessages(history.messages,incoming)}));
  },[call]);
  const showPulse=useCallback((message:Message)=>{
    stick.current=true;
    if(spaceId==='main'&&!waitingForSpace) addMessage(message);
    else selectRoom(null);
    setDraft(saved);setSettings(null);
  },[addMessage,saved,spaceId,waitingForSpace,selectRoom]);
  useEffect(()=>{
    if(spaceId!=='main'||waitingForSpace)return;
    const receive=(event:MessageEvent)=>{
      if (event.data?.type==='mared:pulse') setRetry(n=>n+1);
    };
    navigator.serviceWorker?.addEventListener('message',receive);
    return ()=>navigator.serviceWorker?.removeEventListener('message',receive);
  },[spaceId,waitingForSpace]);
  useEffect(() => {
    if(waitingForSpace)return;
    const request=new AbortController();
    latestRequest.current=request;
    const current=()=>!request.signal.aborted;
    const failed=(reason:unknown)=>{
      if(!current())return;
      if(reason===spaceUnavailable){selectRoom(null);void refreshSpaces();}
      else setState(previous=>previous==='ready'?'ready':'error');
    };
    void fetchMessagePage(spaceId,request.signal).then(async r => {
      if (!current()) return;
      const page=await bridgeLatest(r,knownHead.current,cursor=>fetchMessagePage(spaceId,request.signal,cursor));
      if (!current()) return;
      knownHead.current=r.messages.at(-1)??knownHead.current;
      setHistoryPage(history=>receiveLatest(history,page));setState('ready');
    }).catch(failed);
    return () => request.abort();
  },[retry,spaceId,waitingForSpace,selectRoom,refreshSpaces]);
  useLayoutEffect(()=>()=>{latestRequest.current?.abort();active.current?.abort();olderRequest.current?.abort();stopReactions();clearTimeout(highlightTimer.current);},[stopReactions]);
  useEffect(()=>{
    const shell=frame.current, viewport=window.visualViewport;
    if (!shell || !viewport) return;
    // Some mobile browsers resize only the visual viewport when the keyboard opens.
    function syncViewport() {
      if (!shell || !viewport) return;
      if (viewport.scale===1 && viewport.height>0 && viewport.height<window.innerHeight) {
        shell.style.setProperty('--workspace-visible-height',`${viewport.height}px`);
      } else shell.style.removeProperty('--workspace-visible-height');
    }
    syncViewport();
    viewport.addEventListener('resize',syncViewport);
    return ()=>viewport.removeEventListener('resize',syncViewport);
  },[]);
  const syncStickyTimeline=useCallback(()=>{
    const room=timeline.current;
    if (!room || !room.clientHeight) return;
    scrollExtent.current=room.scrollHeight-room.clientHeight;
    if (stick.current) room.scrollTop=room.scrollHeight;
  },[]);
  useLayoutEffect(()=>{
    const room=timeline.current;
    if (!room) return;
    const previous=anchor.current;
    anchor.current=null;
    if (previous && room.contains(previous.element)) {
      room.scrollTop+=previous.element.getBoundingClientRect().top-previous.top;
      scrollExtent.current=room.scrollHeight-room.clientHeight;
      if (previous.restoreFocus) room.focus({preventScroll:true});
    } else syncStickyTimeline();
  },[actionReceipts,boardOpen,historyPage,syncStickyTimeline]);
  useLayoutEffect(()=>{
    const room=timeline.current;
    if (!room) return;
    // Growing the composer or collapsing the stage changes the scrollport size.
    const observer=new ResizeObserver(syncStickyTimeline);
    observer.observe(room);
    return ()=>observer.disconnect();
  },[syncStickyTimeline]);
  async function loadOlder() {
    if (!nextCursor || olderRequest.current) return;
    const cursor=nextCursor;
    const request=new AbortController();
    olderRequest.current=request;
    const current=()=>!request.signal.aborted;
    setOlderState('loading');
    try {
      const page=await fetchMessagePage(spaceId,request.signal,cursor);
      if (!current()) return;
      const room=timeline.current;
      if (room) {
        const top=room.getBoundingClientRect().top;
        const articles=Array.from(room.querySelectorAll<HTMLElement>('[data-message-id]'));
        const element=articles.find(article=>article.getBoundingClientRect().bottom>top)??articles[0];
        if (element) anchor.current={element,top:element.getBoundingClientRect().top,restoreFocus:document.activeElement===olderButton.current};
      }
      stick.current=false;
      setHistoryPage(history=>receiveOlder(history,cursor,page));
      setOlderState('idle');
    } catch(error) {
      if(current()) {
        if(error===spaceUnavailable){selectRoom(null);void refreshSpaces();}
        else setOlderState('error');
      }
    }
    finally {if (olderRequest.current===request) olderRequest.current=null;}
  }
  const generate=useCallback(async(submission:ChatSubmission)=>{
    if (active.current||waitingForSpace||(spaceId!=='main'&&submission.mode==='first_encounter')) return;
    const {mode}=submission;
    const messageId=submission.messageId??(mode==='message'?crypto.randomUUID():undefined);
    let receiptAnchor=messageId;
    const abort=new AbortController();active.current=abort;stick.current=true;
    failedSubmission.current={...submission,messageId};
    setFileError(undefined);setChatError(undefined);setReply('');setIncoming(undefined);setPhase('thinking');
    const startPacer=()=>replyPacer(abort.signal,text=>{setPhase('speaking');setReply(s=>s+text);});
    let pacer=startPacer();
    try {
      function report(code:string) {
        const error=Object.hasOwn(fileErrors,code)?fileErrors[code as keyof typeof fileErrors]:undefined;
        if(error)setFileError(error);
        else setChatError(submission.replyToMessageId&&(code==='invalid'||code==='quote_unavailable')?'quoteUnavailable':errors[code]??'chatFailed');
      }
      const r=await fetch('/api/chat',{method:'POST',...chatRequest({...submission,messageId,spaceId}),signal:abort.signal});
      if (!r.ok || !r.body) {
        const data=await r.json().catch(()=>null);
        if (abort.signal.aborted) return;
        if (data?.code==='space_unavailable'&&spaceId!=='main'){selectRoom(null);void refreshSpaces();return;}
        if (data?.code==='not_empty' || data?.code==='nothing_to_retry') {failedSubmission.current=null;setRetry(n=>n+1);return;}
        report(data?.code);return;
      }
      for await (const raw of sseData(r.body)) {
        if (abort.signal.aborted) return;
        const e=JSON.parse(raw) as Event;
        if (e.type==='user') {receiptAnchor=e.data.id;addMessage(e.data);if(mode==='message'&&!submission.voiceNote){setEntry('');setFiles([]);setDraftQuote(null);}if(!isVaultPlaceholder(e.data.content))failedSubmission.current={mode:'retry',messageId:e.data.id};}
        if (e.type==='space_action') {
          const action=parseSpaceAction(e.data);
          if(action){
            const key=`${action.task.id}:${action.status}`;
            if(action.space.id===spaceId)void refreshTasks();
            if(!seenActions.current.has(key)){
              // These receipts describe committed work, not model output. A provider reset must not clear them.
              seenActions.current.add(key);
              const receipt={key,action,messageId:receiptAnchor};
              setActionReceipts(previous=>[...previous,receipt]);
            }
          }
        }
        if (e.type==='reaction' && isReaction(e.data.companion_reaction)) patchMessage(e.data.id,{companion_reaction:e.data.companion_reaction});
        if (e.type==='mood' && isMood(e.data.mood)) setIncoming(e.data.mood);
        if (e.type==='reset') {pacer.cancel();pacer=startPacer();setReply('');setIncoming(undefined);setPhase('thinking');}
        if (e.type==='delta') pacer.push(e.data.text);
        if (e.type==='done') {
          await pacer.finish();
          if (!abort.signal.aborted) {
            const {sessionText,sources,suggestions,model,provider,...message}=e.data;
            if (model) setLastModel(provider?`${provider} · ${model}`:model);
            if (sessionText||sources||suggestions) setSessionReplies(old=>({...old,[message.id]:{sessionText,sources,suggestions}}));
            failedSubmission.current=null;addMessage(message);setReply('');
          }
          return;
        }
        if (e.type==='error') {if(e.data.code==='vault_retry')failedSubmission.current=null;report(e.data.code);return;}
      }
      if (!abort.signal.aborted) setChatError('chatFailed');
    } catch {if (!abort.signal.aborted) setChatError('chatFailed');}
    finally {
      pacer.cancel();
      if (active.current===abort) active.current=null;
      if (!abort.signal.aborted) {setReply('');setIncoming(undefined);setPhase('idle');}
    }
  },[addMessage,patchMessage,spaceId,waitingForSpace,selectRoom,refreshSpaces,refreshTasks]);
  useEffect(()=>{
    if (spaceId==='main'&&!waitingForSpace&&!call&&state==='ready' && messages.length===0 && !autoEncounter.current) {
      autoEncounter.current=true;
      void generate({mode:'first_encounter'});
    }
  },[generate,state,messages.length,call,spaceId,waitingForSpace]);
  function retryReply() {
    if (voice.recording) return;
    const last=failedSubmission.current;
    if (last) void generate(last);
    else if (!messages.length&&spaceId==='main') void generate({mode:'first_encounter'});
    else if (messages.at(-1)?.role==='user') void generate({mode:'retry',messageId:messages.at(-1)?.id});
    else {setChatError(undefined);setRetry(n=>n+1);}
  }
  function reset() {
    voice.cancel();
    clearListening();
    callEpoch.current++;
    closeCall();
    visualMemory.clear();
    mirrorMemory.clear();
    latestRequest.current?.abort();latestRequest.current=null;
    knownHead.current=null;
    olderRequest.current?.abort();olderRequest.current=null;
    active.current?.abort();active.current=null;
    stopReactions();setReactionPicker(null);setReacting(new Set());setReactionError(false);
    clearTimeout(highlightTimer.current);setHighlighted(null);setDraftQuote(null);
    anchor.current=null;
    stick.current=true;
    failedSubmission.current=null;
    setLastModel(undefined);
    seenActions.current.clear();setActionReceipts([]);void refreshTasks();
    setHistoryPage(emptyTimeline);setOlderState('idle');setState('ready');
    setSessionReplies({});setEntry('');setFiles([]);setFileError(undefined);setChatError(undefined);setReply('');setIncoming(undefined);setCompact(true);
    autoEncounter.current=true;
    if(spaceId==='main') void generate({mode:'first_encounter'});
    else setPhase('idle');
    void workspace.refresh();
  }
  const callLabel=language==='ar'?'مكالمة':'Call';
  const callDisabled=pending||!!call||state!=='ready'||waitingForSpace;
  const lockDisabled=!hasPin&&pending;
  const handleLock=()=>{if(hasPin){clearListening();lock();}else setSettings('privacy');};
  function showBoard(open:boolean) {
    if(open&&!boardOpen){stopListening();setReactionPicker(null);setDragging(false);dragDepth.current=0;}
    setBoardOpen(open);
  }
  const receiptsByMessage=useMemo(()=>{
    const groups=new Map<string|undefined,ActionReceipt[]>();
    for(const receipt of actionReceipts){
      const key=receipt.messageId&&messageIndex.has(receipt.messageId)?receipt.messageId:undefined;
      const group=groups.get(key);
      if(group)group.push(receipt);
      else groups.set(key,[receipt]);
    }
    return groups;
  },[actionReceipts,messageIndex]);
  const renderReceipts=(id?:string)=>receiptsByMessage.get(id)?.map(({key,action})=><SpaceActionReceipt key={key} action={action} language={language}/>);
  return <div ref={frame} className="frame workspace-frame" style={auraStyle(draft.aura)}><header className="header"><Brand label={copy.brand}/><div className="header-actions">
    <SpacesButton language={language} open={switcher} onClick={()=>{setSwitcher(true);void refreshSpaces();}}/>
    <button className="icon" type="button" disabled={callDisabled} aria-label={callLabel} title={callLabel} onClick={openCall}><Phone size={18} aria-hidden="true"/></button>
    <div className="workspace-desktop-actions"><PreferencesControls/><button className="icon" type="button" disabled={lockDisabled} aria-label={copy.lock} title={copy.lock} onClick={handleLock}><LockKeyhole size={18} aria-hidden="true"/></button></div>
    <button className="icon workspace-memory-shortcut" type="button" disabled={pending} aria-label={copy.memoryMirror} title={copy.memoryMirror} onClick={()=>setMirror(true)}><Sparkles size={18} aria-hidden="true"/></button>
    <button className="icon" type="button" disabled={pending} aria-label={copy.settings} title={copy.settings} onClick={() => setSettings('general')}><Settings2 size={19} aria-hidden="true"/></button>
  </div></header>
  <main className="room"><CompanionStage companionName={draft.name} avatarPreset={draft.avatar} auraColor={draft.aura} moment={messages.length<2?copy.cafe:copy.moment}
    present={pending?`${draft.name} · ${phase==='thinking'?thinking:speaking}`:mood?copy[feeling[mood]]:copy.present} moodTag={mood} isThinking={phase==='thinking'} isStreaming={phase==='speaking'}
    typing={composing&&!pending&&!!entry.trim()} language={language} reducedMotion={draft.reducedMotion} visualPinCount={space?0:visualMemory.pins.length}
    visualPinJumpKey={space?undefined:visualMemory.pins[0]?.message_id} onVisualPinJump={openVisualMemory}
    isCompact={compact} toggleLabel={compact?copy.expandStage:copy.shrinkStage} onToggle={toggleStage} onCall={openCall} callDisabled={callDisabled}/>
    <section className="glass conversation" data-board-open={boardOpen||undefined} aria-labelledby="room-title"
      onDragEnter={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(boardOpen)return;dragDepth.current++;if(!pending&&!voice.recording&&state==='ready')setDragging(true);}}}
      onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();}}
      onDragLeave={()=>{dragDepth.current=Math.max(0,dragDepth.current-1);if(!dragDepth.current)setDragging(false);}}
      onDrop={e=>{if(!e.dataTransfer.types.includes('Files'))return;e.preventDefault();if(boardOpen)return;dragDepth.current=0;setDragging(false);stageFiles(Array.from(e.dataTransfer.files));}}>
      {dragging&&<div className="attachment-drop"><Paperclip size={24}/>{fileCopy.drop}</div>}
      {space?<SpaceContext space={space} language={language} onMain={goMain} boardOpen={boardOpen} boardDisabled={voice.recording} todoCount={board.page?.todoCount} onBoard={showBoard}/>:<header className="conversation-header"><h2 id="room-title" tabIndex={-1}><MessagesSquare size={18}/> {copy.room}</h2></header>}
      <audio ref={listenAudio} hidden preload="none"/>
      <span role="status" className="sr-only">{listening?.phase==='failed'?messageListenCopy[language].failed:listening?.phase==='retry'?messageListenCopy[language].retry:''}</span>
      {space&&<SpaceBoard language={language} open={boardOpen} board={board} files={visualMemory}/>}
      <div className="timeline" id={space?'space-chat-history':undefined} hidden={boardOpen} ref={timeline} role="log" aria-labelledby="room-title" tabIndex={0} onLoadCapture={syncStickyTimeline} onScroll={e=>{
        const a=e.currentTarget,extent=a.scrollHeight-a.clientHeight;
        if(!a.clientHeight)return;
        // Resizing the viewport or loading an image can also emit scroll events.
        if (extent===scrollExtent.current) stick.current=extent-a.scrollTop<40;
        else syncStickyTimeline();
      }}
        onWheel={e=>{if(e.deltaY>0)setCompact(true);}} onTouchMove={()=>{if(timeline.current?.scrollTop)setCompact(true);}}>
        {state === 'loading' && (waitingForSpace&&workspace.listState==='error'?<div className="room-state"><p role="status">{spacesCopy[language].failed}</p><button type="button" className="secondary" onClick={()=>void workspace.refresh()}>{copy.retry}</button></div>:<p className="hint room-state">{copy.loading}</p>)}
        {state === 'error' && <div className="room-state"><p role="status">{copy.failed}</p><button className="secondary" onClick={() => {setState('loading');setRetry(v => v+1);}}>{copy.retry}</button></div>}
        {state==='ready' && !messages.length && !reply && <div className="empty"><span className="brand-mark"><Sparkles size={21}/></span><h3 dir="auto">{space?spacesCopy[language].hello(space.title):copy.cafe}</h3>{pending && <p>{thinking}</p>}</div>}
        {nextCursor && <div className="timeline-history"><button ref={olderButton} className="secondary" type="button" aria-disabled={olderState==='loading'} onClick={()=>void loadOlder()}>{copy.loadOlder}</button><span role="status">{olderState==='loading'?copy.loadingOlder:olderState==='error'?copy.olderFailed:null}</span></div>}
        {days.map(({message:m,day}) => {
          const text=sessionReplies[m.id]?.sessionText??m.content;
          const summary=summaries.get(m.id);
          const listenText=listenTexts.get(m.id);
          const activeListen=listening?.messageId===m.id?listening:undefined;
          const assistantVoiceNote=m.role==='assistant'&&m.voice_note===true&&!summary&&!!listenText;
          const listenControl=listenText?{phase:activeListen?.phase,disabled:listenBlocked,reducedMotion:saved.reducedMotion,canPause:activeListen?.canPause,
            onClick:()=>toggleListen({messageId:m.id,text:listenText,language,companionGender:saved.gender,voicePreset,pausable:assistantVoiceNote})}:undefined;
          const open=reactionPicker===m.id,busy=reacting.has(m.id);
          const quoted=m.reply_to_message_id?messageIndex.get(m.reply_to_message_id):undefined;
          const snippet=quotePreviews.get(m.id);
          return <Fragment key={m.id}>{day && <div className="timeline-day"><time dateTime={day.date}>{day.label}</time></div>}
            <div className={`message-thread${m.role==='user'?' from-user':''}`}>
            <article data-message-id={m.id} data-quote-highlight={highlighted===m.id||undefined} tabIndex={-1} className={`message ${m.role}${summary?' voice-summary-card':''}`}>
              <div className="message-meta"><span><bdi>{sender(m.role)}</bdi> · <time dateTime={m.created_at}>{clock.format(new Date(m.created_at))}</time></span>
                <MessageActions id={m.id} language={language} open={open} onToggle={()=>setReactionPicker(open?null:m.id)} replyDisabled={pending||voice.recording} replyUnavailable={!snippet}
                  onReply={()=>{if(snippet)changeQuote({id:m.id,role:m.role,preview:snippet});}}
                  listen={listenText&&!assistantVoiceNote?listenControl:undefined} copyText={copyTexts.get(m.id)}/>
              </div>
              {m.mood_tag?.startsWith('voice_')&&<span className="voice-turn-tag"><Phone size={12} aria-hidden="true"/>{language==='ar'?'مكالمة':'Voice call'}</span>}
              {m.role==='user'&&m.voice_note===true&&<span className="voice-note-tag"><Mic size={12} aria-hidden="true"/>{voiceNoteBadge[language]}</span>}
              {(m.reply_to_message_id||m.reply_to_preview)&&<MessageQuote language={language} sender={quoted?sender(quoted.role):undefined} preview={m.reply_to_preview} jump={quoted?()=>jumpToQuote(quoted.id):undefined}/>}
              {summary?<><div className="voice-summary-meta"><span><Phone size={15} aria-hidden="true"/>{language==='ar'?'ملخص المكالمة':'Call summary'}</span><bdi>{formatCallDuration(summary.durationMs)}</bdi></div><h3 dir="auto">{summary.title}</h3><ul>{summary.bullets.map((point,i)=><li key={i} dir="auto">{point}</li>)}</ul></>
                :assistantVoiceNote?<VoiceNotePlayer key={`${voicePreset}:${language}`} language={language} listen={listenControl} duration={activeListen?.duration}><MessageMarkdown text={text}/></VoiceNotePlayer>
                :text&&(m.role==='assistant'&&!isVaultPlaceholder(m.content)?<MessageMarkdown text={text}/>:<p dir="auto">{text}</p>)}
              <MessageAttachments items={m.attachments} language={language}/>
              {m.role==='user'&&<PinAttachments messageId={m.id} items={m.attachments} language={language} memory={visualMemory}/>}
              <SourceList label={copy.googleSuggestions} links={sessionReplies[m.id]?.suggestions}/>
              <SourceList label={copy.webSources} links={sessionReplies[m.id]?.sources??m.search_sources}/>
              <MessageReactionBadges id={m.id} language={language} companionName={saved.name} user={m.user_reaction} companion={m.companion_reaction} busy={busy} onRemove={()=>void reactTo(m.id,null)}/>
            </article>
            {open&&<MessageReactionPicker id={m.id} language={language} active={m.user_reaction} busy={busy} onClose={()=>setReactionPicker(null)} onChoose={emoji=>void reactTo(m.id,emoji)}/>}
            </div>
            {renderReceipts(m.id)}
          </Fragment>;
        })}
        {renderReceipts()}
        {reply && <article className="message assistant live-reply" aria-live="off"><span><bdi>{saved.name}</bdi></span><LiveMessageMarkdown text={reply} afterLayout={syncStickyTimeline}/></article>}
      </div>
      <footer className="compose" hidden={boardOpen}>{voice.recording?<VoiceNoteRecordingBar language={language} reducedMotion={saved.reducedMotion===true} voice={voice}
        onCancel={()=>requestAnimationFrame(()=>micButton.current?.focus({preventScroll:true}))}/>:<><AttachmentPreviews items={files} language={language} pending={pending} remove={key=>{setFileError(undefined);setFiles(list=>list.filter(file=>file.key!==key));}}/>
      {draftQuote&&<ReplyDraft language={language} sender={sender(draftQuote.role)} preview={draftQuote.preview} pending={pending} cancel={()=>changeQuote(null)}/>}
      <form onSubmit={e=>{e.preventDefault();if(canSend)void generate({mode:'message',content:entry,files:files.map(item=>item.file),replyToMessageId:draftQuote?.id});}}>
        <input hidden ref={picker} type="file" accept={ATTACHMENT_ACCEPT} multiple onChange={e=>{stageFiles(Array.from(e.currentTarget.files??[]));e.currentTarget.value='';}}/>
        <button className="icon attachment-pick" type="button" aria-label={fileCopy.pick} title={fileCopy.pick} onClick={()=>picker.current?.click()} disabled={pending||state!=='ready'||files.length>=3}><Paperclip size={19}/></button>
        <ComposerField label={copy.composer} direction={directory(language)} value={entry} inputRef={composer} describedBy={quoteNeedsText?'quote-needs-text':undefined} onFocus={()=>{setComposing(true);setCompact(true);}} onBlur={()=>setComposing(false)} onChange={setEntry}
          onPaste={e=>{const incoming=Array.from(e.clipboardData.files);if(incoming.length){e.preventDefault();stageFiles(incoming);}}} readOnly={pending} disabled={state!=='ready'}/>
        <button ref={micButton} className="icon" type="button" aria-label={voiceCopy.mic} title={voiceCopy.mic} disabled={voiceBlocked} onClick={()=>{stopListening();setDragging(false);dragDepth.current=0;void voice.start();}}><Mic size={19} aria-hidden="true"/></button>
        <button className="send" aria-label={copy.send} disabled={!canSend}><ArrowUp size={20}/></button>
      </form>
      {quoteNeedsText&&<p className="hint" id="quote-needs-text">{chatQuoteCopy[language].textRequired}</p>}</>}
      {voice.issue&&<div className="chat-alert" role="status"><span>{voiceCopy[voice.issue]}</span></div>}
      {!voice.recording&&<>
      {fileError&&<div className="chat-alert" role="status"><span>{fileCopy[fileError]}</span>{fileError==='vision'&&<button className="text-button" type="button" onClick={retryReply}>{copy.retry}</button>}</div>}
      {chatError && <div className="chat-alert" role="status"><span>{chatError==='quoteUnavailable'?chatQuoteCopy[language].failed:copy[chatError]}</span>{chatError!=='vaultRetry'&&chatError!=='quoteUnavailable'&&<button type="button" className="text-button" onClick={retryReply}>{copy.retry}</button>}</div>}
      {reactionError&&<div className="chat-alert" role="status"><span>{messageActionCopy[language].failed}</span></div>}
      {!mirror&&messages.some(m=>m.attachments?.length)&&<VisualMemoryNotice memory={visualMemory} language={language}/>}
      </>}
      </footer>
    </section>
  </main>
  {settings && <SettingsDrawer providerLabel={providerLabel} lastModel={lastModel} saved={saved} hasPin={hasPin} biometrics={biometrics} onBio={onBio} close={() => {setSettings(null);setDraft(saved);}} preview={setDraft} onSave={c => {onSave(c);setDraft(c);}} onPin={onPin} onWipe={reset} privacyFirst={settings === 'privacy'} onLock={handleLock} lockDisabled={lockDisabled} onPulse={showPulse} onMirror={()=>{setSettings(null);setDraft(saved);setMirror(true);}}/>}
  {mirror && <MemoryMirror companionName={saved.name} hasPin={hasPin} visualMemory={space?mirrorMemory:visualMemory} onClose={()=>setMirror(false)}/>}
  {call&&spaceId==='main'&&<VoiceCall language={language} name={saved.name} gender={saved.gender} avatar={saved.avatar} aura={saved.aura} reducedMotion={saved.reducedMotion} onClose={closeCall} onMessages={addVoiceMessages} onSpaceTaskChange={()=>{void refreshSpaces();}}/>}
  {switcher&&<SpacesDrawer workspace={workspace} language={language} onClose={()=>setSwitcher(false)}/>}
  {callNotice&&<SpaceCallNotice language={language} cancel={()=>setCallNotice(false)} onMain={goMain}/>}
  </div>;
}

function quotePreview(message:Message) {
  const text=message.content.trim();
  if (message.attachments?.length||message.mood_tag==='call_summary'||!text||isVaultPlaceholder(text)
    ||Object.values(searchPlaceholders).includes(text)||vaultGate(text)) return '';
  const clean=Array.from(text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').replace(/[\s\x00-\x1f\x7f]+/g,' ').trim());
  return clean.length>160?`${clean.slice(0,159).join('')}…`:clean.join('');
}

function formatCallDuration(ms:number) {
  const seconds=Math.floor(ms/1000);
  return `${Math.floor(seconds/60).toString().padStart(2,'0')}:${(seconds%60).toString().padStart(2,'0')}`;
}

function SourceList({links,label}:{links?:Source[];label:string}) {
  if (!links?.length) return null;
  return <div className="reply-sources"><strong>{label}</strong><ul>{links.map(link=><li key={link.url}><a href={link.url} target="_blank" rel="noopener noreferrer"><bdi>{link.title}</bdi></a></li>)}</ul></div>;
}
