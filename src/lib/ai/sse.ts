export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader=body.getReader(), decoder=new TextDecoder();
  let tail='', data:string[]=[];
  try {
    while (true) {
      const {done,value}=await reader.read();
      tail+=done?decoder.decode()+'\n\n':decoder.decode(value,{stream:true});
      let i:number;
      while ((i=tail.indexOf('\n'))>=0) {
        const line=tail.slice(0,i).replace(/\r$/,'');tail=tail.slice(i+1);
        if (!line && data.length) { yield data.join('\n'); data=[]; }
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /,''));
      }
      if (tail.length+data.reduce((n,s)=>n+s.length,0)>256_000) throw new Error('Oversized stream event');
      if (done) break;
    }
  } finally {
    // A teed fetch body may defer cancel until its other branch drains. Never
    // hold UI completion or provider failover on that cancellation promise.
    void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
