import test from 'node:test';
import assert from 'node:assert/strict';

const impl=await import('../src/lib/search/serper.ts').catch(error=>{
  if(error.code!=='ERR_MODULE_NOT_FOUND'||!error.url?.endsWith('/search/serper.ts')) throw error;
  return null;
});
const run=(query,language,send,options={})=>{
  assert.ok(impl,'Serper client is not implemented');
  return impl.searchSerper(query,language,{apiKey:' serper-fixture ',send,...options});
};

test('Serper sends only the current query, with Egypt localization for Arabic text or preference',async()=>{
  for(const [query,language,local] of [['weather in Cairo','en',false],['Cairo forecast','ar',true],['سعر الذهب النهاردة','en',true]]){
    const result=await run(` ${query} `,language,async(url,init)=>{
      assert.equal(String(url),'https://google.serper.dev/search');
      assert.equal(init.method,'POST');
      assert.equal(init.redirect,'error');
      assert.equal(init.cache,'no-store');
      assert.equal(new Headers(init.headers).get('X-API-KEY'),'serper-fixture');
      assert.equal(new Headers(init.headers).get('Content-Type'),'application/json');
      assert.deepEqual(JSON.parse(init.body),{q:query,num:5,...(local?{gl:'eg',hl:'ar'}:{})});
      return Response.json({organic:[{title:'Headline',snippet:'Forecast',link:'https://example.com/report',date:'Dec 4, 2026'}]});
    });
    assert.deepEqual(result.organic,[{title:'Headline',snippet:'Forecast',link:'https://example.com/report',date:'Dec 4, 2026'}]);
  }
});

test('Serper projects bounded cards and up to five unique safe organic links',async()=>{
  const make=(link)=>({link,title:'A'.repeat(300),snippet:'B'.repeat(900),date:'D'.repeat(200),unneeded:'private upstream field'});
  const bad=['javascript:alert(1)','http://example.com','https://user:pw@example.com/','https://127.0.0.1/','https://[::1]/','https://foo.local/','https://bad.example.com:3000/','https://bad.example.com/\n','https://bad.example.com\\foo'];
  const a='https://news.example.com/';
  const result=await run('gold price','en',async()=>Response.json({
    answerBox:{title:' Quote\u0000 today ',answer:'123',snippet:'other',link:'https://news.example.com/quote',imageUrl:'https://ignore.example.com/'},
    knowledgeGraph:{title:'Background',description:'History',descriptionLink:'https://example.com/history',attributes:{large:'ignored'}},
    organic:[...bad.map(make),make(a),make(a),...Array.from({length:7},(_,i)=>make(`https://news.example.com/${i}`))],
  }));
  assert.deepEqual(result.answerBox,{title:'Quote today',text:'123',link:'https://news.example.com/quote'});
  assert.deepEqual(result.knowledgeGraph,{title:'Background',text:'History',link:'https://example.com/history'});
  assert.deepEqual(result.organic.map(item=>item.link),[a,...Array.from({length:4},(_,i)=>`https://news.example.com/${i}`)]);
  assert.deepEqual(result.organic[0],{title:'A'.repeat(160),snippet:'B'.repeat(480),link:a,date:'D'.repeat(64)});
});

test('Serper rejects invalid queries or missing configuration before calling transport',async()=>{
  const never=()=>assert.fail('transport must not run');
  for(const query of ['', '  ', 'x'.repeat(501), 'hi\0there']) await assert.rejects(run(query,'en',never),{code:'invalid'});
  await assert.rejects(run('forecast','en',never,{apiKey:' '}),{code:'unavailable'});
});

test('Serper bounds bodies and avoids surfacing upstream error messages',async()=>{
  for (const status of [401,403,429]) {
    await assert.rejects(run('forecast','en',async()=>new Response('secret diagnostic',{status})),{code:'unavailable',message:'unavailable'});
  }
  await assert.rejects(run('forecast','en',async()=>new Response('x'.repeat(128*1024+1))),{code:'unavailable'});
  await assert.rejects(run('forecast','en',async()=>Response.json({unexpected:true})),{code:'unavailable'});
});

test('Serper enforces a 4.5s deadline even if fetch ignores cancellation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let signal;
  const result=run('forecast','en',(_url,init)=>{signal=init.signal;return new Promise(()=>{});});
  const expected=assert.rejects(result,{code:'unavailable'});
  await Promise.resolve();
  t.mock.timers.tick(4499);
  assert.equal(signal.aborted,false);
  t.mock.timers.tick(1);
  await expected;
  assert.equal(signal.aborted,true);
});

test('Serper cancels a stalled body when its caller aborts',async()=>{
  const abort=new AbortController();
  let cancelled=false,reached;
  const reading=new Promise(resolve=>{reached=resolve;});
  const result=run('forecast','en',async()=>new Response(new ReadableStream({
    pull(){reached();},cancel(){cancelled=true;},
  })),{signal:abort.signal});
  const reason=new Error('caller cancelled');
  const expected=assert.rejects(result,error=>error===reason);
  await reading;
  abort.abort(reason);
  await expected;
  assert.equal(cancelled,true);
});
