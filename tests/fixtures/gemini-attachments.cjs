// Loaded only by the isolated synthetic browser test. No Google request can leave this process.
const realFetch=globalThis.fetch;
let imageAttempts=0;
globalThis.fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  if(url.origin!=='https://generativelanguage.googleapis.com')return realFetch(input,init);
  const body=JSON.parse(init.body);
  const last=body.contents.at(-1).parts;
  const inline=last.filter(part=>part.inlineData).map(part=>part.inlineData);
  const user=last.map(part=>part.text??'').join('\n');
  const system=body.systemInstruction.parts[0].text;
  let answer='Synthetic greeting for Orbit QA testing.';
  if(inline.some(part=>part.mimeType==='image/png')){
    if(!inline.every(part=>Buffer.from(part.data,'base64').length>0))throw Error('Missing image bytes');
    if(++imageAttempts<=3)return new Response('Synthetic temporary failure',{status:503});
    answer=system.includes('Orbit QA')?'Synthetic screenshot action: check the visible error first.':'Synthetic screenshot: wrong companion';
  } else if(inline.some(part=>part.mimeType==='application/pdf'))answer='Synthetic PDF action: review the payment terms.';
  else if(user.includes('<attached_file'))answer=user.includes('Use only synthetic notes')&&user.includes('"fixture":true')?'Synthetic text and JSON understood.':'Synthetic file context missing.';
  const chunk=JSON.stringify({candidates:[{content:{parts:[{text:`[[MOOD:copilot]]\n${answer}`}]},finishReason:'STOP'}]});
  return new Response(`data: ${chunk}\n\n`,{headers:{'Content-Type':'text/event-stream'}});
};
