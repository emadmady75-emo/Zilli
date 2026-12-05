import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, X } from 'lucide-react';
import type { Language } from '@/lib/preferences';
import { requestTranscription, VoiceClientError } from '@/lib/voice/client-api';
import { startVoiceNoteRecording, VOICE_NOTE_LIMIT_MS } from '@/lib/voice/voice-note-recorder';
import { formatVoiceNoteTime, VoiceNoteWave } from './voice-note-wave';
import './voice-notes.css';

export const voiceNoteComposerCopy={
  en:{mic:'Record voice note', starting:'Opening microphone…', recording:'Recording voice note', finalizing:'Finishing recording…', ready:'Ready to send', capped:'90-second limit reached. Send or cancel.', transcribing:'Transcribing…', cancel:'Cancel voice note', send:'Send voice note', unsupported:'Voice recording is not available here.', microphone:'Couldn’t open the microphone. Check its permissions and try again.', recordingError:'Couldn’t record audio. Try again.', clip:'This recording is too large. Try a shorter voice note.', empty:'No speech heard. Try recording again.', transcribe:'Couldn’t transcribe that voice note. Try sending again or cancel.'},
  ar:{mic:'سجّل فويس نوت', starting:'بنفتح الميكروفون…', recording:'بنسجّل فويس نوت', finalizing:'بنخلّص التسجيل…', ready:'جاهز للإرسال', capped:'وصلت لـ٩٠ ثانية. ابعت التسجيل أو الغيه.', transcribing:'بنحوّل الصوت لنص…', cancel:'إلغاء الفويس نوت', send:'ابعت الفويس نوت', unsupported:'تسجيل الصوت مش متاح هنا.', microphone:'ما قدرناش نفتح الميكروفون. اتأكد من الإذن وجرّب تاني.', recordingError:'ما قدرناش نسجّل الصوت. جرّب تاني.', clip:'التسجيل حجمه كبير. جرّب فويس نوت أقصر.', empty:'ما سمعناش كلام واضح. جرّب تسجّل تاني.', transcribe:'ما قدرناش نحوّل الفويس نوت لنص. جرّب تبعته تاني أو الغيه.'},
};

type State='idle'|'starting'|'recording'|'finalizing'|'ready'|'capped'|'transcribing';
type Issue='unsupported'|'microphone'|'recordingError'|'clip'|'empty'|'transcribe';
type Attempt={abort:AbortController;started?:number;stop?:()=>void;clip?:Blob;sending?:boolean};

export function useVoiceNoteComposer(language:Language,blocked:boolean,onSend:(text:string)=>void) {
  const [state,setState]=useState<State>('idle');
  const [issue,setIssue]=useState<Issue>();
  const [elapsed,setElapsed]=useState(0);
  const attempt=useRef<Attempt|null>(null);
  // A result must use the current chat handler, but never outlive its capture.
  const sendCurrent=useRef(onSend);
  useLayoutEffect(()=>{sendCurrent.current=onSend;},[onSend]);
  const dispose=useCallback(()=>{
    attempt.current?.abort.abort();
    attempt.current=null;
  },[]);
  const cancel=useCallback(()=>{dispose();setState('idle');setIssue(undefined);},[dispose]);
  useLayoutEffect(()=>{
    const hide=()=>{if(document.visibilityState==='hidden')cancel();};
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('pagehide',cancel);
    return ()=>{
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('pagehide',cancel);
      dispose();
    };
  },[cancel,dispose]);
  useLayoutEffect(()=>{if(blocked)cancel();},[blocked,cancel]);
  useEffect(()=>{
    if(state!=='recording') return;
    const timer=setInterval(()=>{
      const start=attempt.current?.started;
      if(start!==undefined) setElapsed(Math.min(VOICE_NOTE_LIMIT_MS,performance.now()-start));
    },125);
    return ()=>clearInterval(timer);
  },[state]);

  function finishWith(error:Issue) {dispose();setState('idle');setIssue(error);}
  async function transcribe(current:Attempt,audio:Blob) {
    setIssue(undefined);
    setState('transcribing');
    try {
      const text=await requestTranscription(audio,language,current.abort.signal);
      if (attempt.current!==current) return;
      if (!text) {finishWith('empty');return;}
      cancel();
      sendCurrent.current(text);
    } catch(error) {
      if (attempt.current!==current) return;
      if (error instanceof VoiceClientError && error.code==='clip') {finishWith('clip');return;}
      current.sending=false;
      setIssue('transcribe');
      setState('ready');
    }
  }
  async function start() {
    if(blocked||attempt.current) return;
    const current:Attempt={abort:new AbortController()};
    attempt.current=current;
    setIssue(undefined);setElapsed(0);setState('starting');
    try {
      const recording=await startVoiceNoteRecording(current.abort.signal,result=>{
        if(attempt.current!==current) return;
        if('issue' in result) {finishWith(result.issue==='recording'?'recordingError':result.issue);return;}
        current.clip=result.audio;
        if(result.capped) setElapsed(VOICE_NOTE_LIMIT_MS);
        else if(current.started!==undefined) setElapsed(Math.min(VOICE_NOTE_LIMIT_MS,performance.now()-current.started));
        current.started=undefined; // An already queued tick must not overwrite the final timer.
        if(current.sending) void transcribe(current,result.audio);
        else setState(result.capped?'capped':'ready');
      });
      if(attempt.current!==current) return;
      current.started=recording.started;
      current.stop=recording.stop;
      setState('recording');
    } catch(error) {
      if(attempt.current!==current) return;
      const code=error instanceof VoiceClientError?error.code:null;
      finishWith(code==='microphone'||code==='unsupported'?code:'recordingError');
    }
  }
  function send() {
    const current=attempt.current;
    if(blocked||!current||current.sending||(!current.clip&&!current.stop)) return;
    current.sending=true;
    if(current.clip) void transcribe(current,current.clip);
    else {setState('finalizing');current.stop?.();}
  }
  return {state,issue,elapsed,recording:state!=='idle',start,cancel,send};
}

export function VoiceNoteRecordingBar({language,reducedMotion,voice,onCancel}:{language:Language;reducedMotion:boolean;voice:ReturnType<typeof useVoiceNoteComposer>;onCancel?:()=>void}) {
  const cancelButton=useRef<HTMLButtonElement>(null);
  useLayoutEffect(()=>{cancelButton.current?.focus({preventScroll:true});},[]);
  if(!voice.recording) return null;
  const labels=voiceNoteComposerCopy[language];
  const live=voice.state==='recording';
  const canSend=live||voice.state==='ready'||voice.state==='capped';
  return <div className="voice-note-recording" data-active={live||undefined} data-reduced-motion={reducedMotion||undefined}>
    <button ref={cancelButton} className="icon voice-note-cancel" type="button" aria-label={labels.cancel} title={labels.cancel} onClick={()=>{voice.cancel();onCancel?.();}}><X size={20} aria-hidden="true"/></button>
    <div className="voice-note-indicator">
      <span className="voice-note-dot" aria-hidden="true"/>
      <bdi className="voice-note-time">{formatVoiceNoteTime(Math.floor(voice.elapsed/1_000))}</bdi>
      <VoiceNoteWave active={live} reducedMotion={reducedMotion}/>
    </div>
    <span className="voice-note-recording-status" role="status">{voice.state!=='idle'&&labels[voice.state]}</span>
    <button className="send" type="button" disabled={!canSend} aria-label={labels.send} title={labels.send} onClick={voice.send}><ArrowUp size={20} aria-hidden="true"/></button>
  </div>;
}
