type Clock<T>={now:()=>number;schedule:(fn:()=>void,delay:number)=>T;cancel:(timer:T)=>void};
const browserClock={now:()=>performance.now(),schedule:(fn:()=>void,delay:number)=>setTimeout(fn,delay),cancel:(timer:ReturnType<typeof setTimeout>)=>clearTimeout(timer)};
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});

export function replyPacer<T>(signal:AbortSignal,emit:(text:string)=>void,clock?:Clock<T>,sample=Math.random()) {
  return clock ? createPacer(signal,emit,clock,sample) : createPacer(signal,emit,browserClock,sample);
}

function createPacer<T>(signal:AbortSignal,emit:(text:string)=>void,clock:Clock<T>,sample:number) {
  const firstAt=clock.now()+1800+Math.floor(sample*700);
  let flushAt=firstAt, buffer='', ended=false, settled=false;
  let timer:T|undefined, resolve:()=>void;
  const drained=new Promise<void>(done=>{resolve=done;});
  function stop() {
    if (settled) return;
    settled=true;buffer='';
    if(timer!==undefined)clock.cancel(timer);
    signal.removeEventListener('abort',stop);
    resolve();
  }
  function schedule() {
    if (settled || timer!==undefined || !buffer) return;
    timer=clock.schedule(tick,Math.max(0,Math.ceil(flushAt-clock.now())));
  }
  function tick() {
    timer=undefined;
    if (settled) return;
    if (clock.now()<flushAt) {schedule();return;}
    const count=Math.min(44,3+Math.floor(buffer.length/55));
    let end=buffer.length,i=0;
    for (const unit of segmenter.segment(buffer)) {if (i++===count) {end=unit.index;break;}}
    const text=buffer.slice(0,end);buffer=buffer.slice(end);
    flushAt=clock.now()+40;
    if(text)emit(text);
    if (!buffer && ended) stop(); else schedule();
  }
  if (signal.aborted) stop(); else signal.addEventListener('abort',stop,{once:true});
  return {
    push(text:string) {if (!settled && !ended) {buffer+=text;schedule();}},
    finish() {ended=true;if (!buffer) stop();return drained;},
    cancel:stop,
  };
}
