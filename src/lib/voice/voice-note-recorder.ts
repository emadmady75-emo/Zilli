import { MAX_AUDIO_BYTES, recorderMime } from './client.ts';
import { VoiceClientError } from './client-api.ts';

export const VOICE_NOTE_LIMIT_MS=90_000;
type RecordingResult = {audio:Blob;capped:boolean} | {issue:'clip'|'recording'|'empty'};
type RecorderEnvironment = {
  mediaDevices?:Pick<MediaDevices,'getUserMedia'>;
  Recorder?:typeof MediaRecorder;
  now:()=>number;
  schedule:typeof setTimeout;
  unschedule:typeof clearTimeout;
};

export async function startVoiceNoteRecording(
  signal:AbortSignal, onFinish:(result:RecordingResult)=>void,
  {mediaDevices,Recorder,now,schedule,unschedule}:RecorderEnvironment={
    mediaDevices:navigator.mediaDevices,Recorder:globalThis.MediaRecorder,now:()=>performance.now(),schedule:setTimeout,unschedule:clearTimeout,
  },
) {
  signal.throwIfAborted();
  if (!mediaDevices?.getUserMedia || !Recorder) throw new VoiceClientError('unsupported');
  const mime = recorderMime(value=>Recorder.isTypeSupported(value));
  // Browser defaults vary; request a modest bitrate and still enforce actual bytes.
  let stream:MediaStream;
  try {stream=await mediaDevices.getUserMedia({audio:true});}
  catch {signal.throwIfAborted();throw new VoiceClientError('microphone');}
  let tracksReleased=false;
  function release() {
    if (tracksReleased) return;
    tracksReleased=true;
    for (const track of stream.getTracks()) track.stop();
  }
  if (signal.aborted) {release();signal.throwIfAborted();}
  let recorder:MediaRecorder;
  try {recorder=new Recorder(stream,{...(mime?{mimeType:mime}:{}),audioBitsPerSecond:96_000});}
  catch {release();throw new VoiceClientError('recording');}

  let chunks:Blob[]=[],size=0;
  let started=now(),deadline:ReturnType<typeof setTimeout>|undefined,settle:ReturnType<typeof setTimeout>|undefined;
  let finished=false,stopping=false,capped=false;
  function dispose() {
    finished=true;
    chunks=[];
    unschedule(deadline);
    unschedule(settle);
    signal.removeEventListener('abort',dispose);
    recorder.ondataavailable=recorder.onstop=recorder.onerror=null;
    if (recorder.state!=='inactive') {try {recorder.stop();} catch { /* Already stopped. */ }}
    release();
  }
  function finish(result:RecordingResult) {
    if (finished) return;
    dispose();
    if (!signal.aborted) onFinish(result);
  }
  function stop(atLimit=false) {
    if (finished || stopping) return;
    stopping=true;
    capped=atLimit;
    unschedule(deadline);
    // Final data and stop may be asynchronous (especially on Safari).
    settle=schedule(()=>finish({issue:'recording'}),2_000);
    try {if(recorder.state!=='inactive') recorder.stop();}
    catch {finish({issue:'recording'});}
    finally {release();}
  }
  recorder.ondataavailable=({data})=>{
    if (!data.size || finished) return;
    size+=data.size;
    if (size>MAX_AUDIO_BYTES) {finish({issue:'clip'});return;}
    chunks.push(data);
  };
  recorder.onstop=()=>{
    const type=recorder.mimeType||chunks[0]?.type||mime;
    if (!size) {finish({issue:'empty'});return;}
    if (!type) {finish({issue:'recording'});return;}
    finish({audio:new Blob(chunks,{type}),capped});
  };
  recorder.onerror=()=>finish({issue:'recording'});
  signal.addEventListener('abort',dispose,{once:true});
  try {recorder.start(250);}
  catch {dispose();throw new VoiceClientError('recording');}
  started=now();
  deadline=schedule(()=>stop(true),VOICE_NOTE_LIMIT_MS);
  return {stop:()=>stop(),started};
}
