import assert from 'node:assert/strict';
import {test} from 'node:test';

const impl = await import('../src/lib/voice/live-token.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/voice/live-token.ts')) throw error;
  return null;
});
const origin = 'https://mared.example.test';
const owner = 'verified-user';
const time = {timezone:'Africa/Cairo', clientIsoTime:'2026-12-02T17:58:17.293Z'};
const now = new Date('2026-12-02T17:58:30.000Z');
const env = {GEMINI_LIVE_ENABLED:'on', GEMINI_API_KEY:'fixture-not-a-real-key'};
const token = 'auth_tokens/offline-fixture';
const profile = {nickname:'عمدة', user_gender:'male', preferred_language:'ar', onboarding_completed:true};
const companion = {companion_name:'سوسو', companion_gender:'female', personality_tuner:{mood:78,honesty:35,replyLength:20}};
const pin = {
  id:'5b36a04e-d969-4a05-885d-f1631cfa0402', message_id:'5b36a04e-d969-4a05-885d-f1631cfa0403',
  attachment_id:'5b36a04e-d969-4a05-885d-f1631cfa0404', created_at:'2026-11-28T14:00:00Z',
  kind:'image', title:'Sketchbook', summary:'A blue bicycle beside a leafy tree.',
  attachment:{url:'https://raw-attachment.example.test/private'},
};
const hot = {revision:'internal-revision-fixture', bio_summary:'Enjoys restoring bicycles', vibe_style:'friendly_bold',
  life_pace:'balanced', core_traits:{hobby:'cycling'}, preferences:['Strong coffee','[Private vault reply]'],
  open_loops:[{topic:'Repair the front wheel', context:'First workshop visit', hidden:'loop-private-fixture'}],
  blind_spots:[{area:'blind-spot-fixture', priority:4}], secrets_vault:['vault-private-fixture'],
};
const request = (body = time, headers = {}, signal) => new Request(`${origin}/api/voice/live-token`, {
  method:'POST', headers:{origin,'content-type':'application/json',...headers}, body:JSON.stringify(body), signal,
});
function harness({claims = {data:{claims:{sub:owner}}, error:null}, results = {}, mint, ...overrides} = {}) {
  assert.ok(impl, 'Live token handler is not implemented');
  const calls = [];
  const fixtures = {user_profiles:profile, companion_settings:companion, get_hot_memory:hot, list_visual_memories:[pin], list_spaces:[]};
  const result = name => Object.hasOwn(results,name) ? results[name] : {data:fixtures[name],error:null};
  const db = {
    auth:{getClaims:async () => {calls.push(['claims']);return claims;}},
    from(name) {
      if(name==='space_tasks')return {select(){return this;},eq(){return this;},in(){return this;},order(){return this;},limit(){return this;},abortSignal(){return Promise.resolve(result(name));}};
      return {select(fields) {return {eq(key,value) {
        calls.push(['select',name,fields,key,value]);
        assert.equal(key,'user_id');
        assert.equal(value,owner);
        return {abortSignal(signal) {assert.ok(signal instanceof AbortSignal);return this;}, maybeSingle:async () => result(name)};
      }};}};
    },
    rpc(name) {
      calls.push(['rpc',name]);
      assert.ok(['get_hot_memory','list_visual_memories','list_spaces','list_space_visual_memories'].includes(name));
      return {abortSignal(signal) {assert.ok(signal instanceof AbortSignal);return Promise.resolve(result(name));}};
    },
  };
  const handle = impl.createLiveTokenHandler({createDb:async () => {calls.push(['db']);return db;}, env, now:() => now,
    mint:mint ?? (async (...args) => {calls.push(['mint',...args]);return {name:token};}), ...overrides});
  return {handle,calls};
}
async function check(response,status,payload) {
  assert.equal(response.status,status);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await response.json(),payload);
}

test('rejects foreign origins without reading the body or checking credentials', async () => {
  const {handle,calls} = harness();
  for (const headers of [{origin:'https://other.example.test'},{'sec-fetch-site':'cross-site'}]) {
    const req = request(time,headers);
    await check(await handle(req),403,{code:'unauthorized'});
    assert.equal(req.bodyUsed,false);
  }
  assert.deepEqual(calls,[]);
});

test('claims are required before reading clock data or checking Gemini availability', async () => {
  for (const claims of [{data:null,error:null},{data:{claims:{sub:owner}},error:Error('fixture auth error')}]) {
    const {handle,calls} = harness({claims, env:{}});
    const req = request();
    await check(await handle(req),401,{code:'unauthorized'});
    assert.equal(req.bodyUsed,false);
    assert.deepEqual(calls,[['db'],['claims']]);
  }
});

test('the Live switch is opt-in even with a Gemini key configured', async () => {
  const {handle,calls} = harness({env:{GEMINI_API_KEY:env.GEMINI_API_KEY}});
  await check(await handle(request()),200,{fallback:true,reason:'disabled'});
  assert.deepEqual(calls,[['db'],['claims']]);
});

test('a missing Gemini key falls back before loading profile or memory', async () => {
  const {handle,calls} = harness({env:{...env,GEMINI_API_KEY:'  '}});
  await check(await handle(request()),200,{fallback:true,reason:'missing_key'});
  assert.deepEqual(calls,[['db'],['claims']]);
});

test('the real SDK sends the constrained v1beta setup without returning the API key or prompt', async (t) => {
  const requests = [];
  // Exercise the installed SDK's serialization while replacing its entire transport.
  t.mock.method(globalThis,'fetch',async (url, init) => {
    requests.push({url:String(url), method:init.method, headers:new Headers(init.headers), body:JSON.parse(init.body)});
    return Response.json({name:token});
  });
  const {handle,calls} = harness({mint:impl.mintGeminiLiveToken});
  await check(await handle(request({...time, userId:'foreign-user', model:'client-model', companionGender:'male',
    systemInstruction:'client-prompt', mode:'manual', realtimeInputConfig:{automaticActivityDetection:{disabled:true}},
  })),200,{token, model:'gemini-4-live', voiceName:'Aoede', expiresAt:'2026-12-02T18:08:30.000Z',searchEnabled:true,spaceTasksEnabled:false});
  assert.equal(requests.length,1);
  const [sent] = requests;
  assert.equal(new URL(sent.url).pathname,'/v1beta/auth_tokens');
  assert.equal(sent.method,'POST');
  assert.equal(sent.headers.get('x-goog-api-key'),env.GEMINI_API_KEY);
  assert.equal(sent.body.uses,1);
  assert.equal(sent.body.expireTime,'2026-12-02T18:08:30.000Z');
  assert.equal(sent.body.newSessionExpireTime,'2026-12-02T17:59:30.000Z');
  assert.equal(Object.hasOwn(sent.body,'fieldMask'),false,'omitting fieldMask locks all setup fields');
  const setup = sent.body.bidiGenerateContentSetup;
  assert.equal(setup.model,'models/gemini-4-live');
  assert.deepEqual(setup.generationConfig.responseModalities,['AUDIO']);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,'Aoede');
  assert.deepEqual(setup.inputAudioTranscription,{});
  assert.deepEqual(setup.outputAudioTranscription,{});
  assert.deepEqual(setup.tools,[{googleSearch:{}}]);
  assert.deepEqual(setup.realtimeInputConfig,{automaticActivityDetection:{disabled:false}});
  const instruction = setup.systemInstruction.parts.map(p => p.text).join('\n');
  assert.match(instruction,/December 2, 2026 at 7:58:17 PM \(Africa\/Cairo\)/);
  assert.match(instruction,/Mood 78\/100/);
  assert.match(instruction,/calm and warm in serious moments, lively and witty when playful/);
  assert.match(instruction,/Egyptian Arabic.*never MSA tanween/);
  assert.match(instruction,/سامعاك، شايفاك، فاهماك، معاك/);
  assert.match(instruction,/عمدة/);
  assert.match(instruction,/سوسو/);
  assert.match(instruction,/1 to 2 short, natural spoken sentences/);
  assert.match(instruction,/never speak or emit internal tags/);
  assert.doesNotMatch(instruction,/\[\[(?:MOOD|REACT):/);
  for (const context of ['restoring bicycles','Repair the front wheel','A blue bicycle beside a leafy tree.']) assert.ok(instruction.includes(context));
  for (const excluded of ['client-prompt','foreign-user','client-model','عمده','vault-private-fixture','[Private vault reply]',
    'internal-revision-fixture','loop-private-fixture','blind-spot-fixture',pin.id,pin.attachment_id,pin.attachment.url]) {
    assert.ok(!instruction.includes(excluded),excluded);
  }
  assert.deepEqual(calls.map(([operation,name]) => [operation,name]),[
    ['db',undefined], ['claims',undefined], ['select','user_profiles'], ['select','companion_settings'],
    ['rpc','get_hot_memory'], ['rpc','list_visual_memories'], ['rpc','list_spaces'],
  ]);
});

test('an environment model override and saved English male companion select Puck', async () => {
  const {handle,calls} = harness({env:{...env,GEMINI_LIVE_MODEL:' gemini-3.8-live '}, results:{
    user_profiles:{data:{...profile, preferred_language:'en'},error:null},
    companion_settings:{data:{...companion, companion_gender:'male'},error:null},
  }});
  await check(await handle(request()),200,{token, model:'gemini-3.8-live', voiceName:'Puck', expiresAt:'2026-12-02T18:08:30.000Z',searchEnabled:true,spaceTasksEnabled:false});
  const {liveConnectConstraints} = calls.find(([operation]) => operation === 'mint')[2];
  assert.equal(liveConnectConstraints.model,'gemini-3.8-live');
  assert.match(liveConnectConstraints.config.systemInstruction,/talk like a close friend in English/);
});

test('uses only a gender-compatible saved voice preset in the locked token',async()=>{
  for (const [companion_gender, voice_preset, expectedVoice] of [['female','kore','Kore'],['male','fenrir','Fenrir'],['female','fenrir','Aoede']]) {
    const {handle,calls}=harness({results:{companion_settings:{data:{...companion,companion_gender,voice_preset},error:null}}});
    await check(await handle(request({...time,voicePreset:'charon'})),200,{token,model:'gemini-4-live',voiceName:expectedVoice,expiresAt:'2026-12-02T18:08:30.000Z',searchEnabled:true,spaceTasksEnabled:false});
    assert.match(calls.find(([op,table])=>op==='select'&&table==='companion_settings')[2],/\bvoice_preset\b/);
    assert.equal(calls.find(([op])=>op==='mint')[2].liveConnectConstraints.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,expectedVoice);
  }
});

test('a configured Serper key locks web_search as the only tool through the real SDK', async t => {
  const serperKey = 'serper-fixture-never-forwarded';
  const payloads = [];
  t.mock.method(globalThis,'fetch',async (_url, init) => {
    payloads.push(init.body);
    return Response.json({name:token});
  });
  const {handle} = harness({env:{...env, AI_GOOGLE_SEARCH:'off', SERPER_API_KEY:serperKey}, mint:impl.mintGeminiLiveToken});
  await check(await handle(request()),200,{token, model:'gemini-4-live', voiceName:'Aoede', expiresAt:'2026-12-02T18:08:30.000Z',searchEnabled:true,spaceTasksEnabled:false});
  assert.equal(payloads.length,1);
  assert.ok(!payloads[0].includes(serperKey));
  const setup = JSON.parse(payloads[0]).bidiGenerateContentSetup;
  assert.equal(setup.tools.length,1);
  assert.equal(setup.tools[0].googleSearch,undefined);
  const [declaration] = setup.tools[0].functionDeclarations;
  assert.equal(declaration.name,'web_search');
  assert.equal(declaration.behavior,'BLOCKING');
  assert.equal(declaration.parameters.type,'OBJECT');
  assert.deepEqual(Object.keys(declaration.parameters.properties),['query']);
  assert.equal(declaration.parameters.properties.query.type,'STRING');
  assert.deepEqual(declaration.parameters.required,['query']);
  const instruction = setup.systemInstruction.parts.map(p => p.text).join('\n');
  assert.match(instruction,/CAPABILITY OVERRIDE/);
  assert.match(instruction,/web_search/);
  assert.doesNotMatch(instruction,/Google Search (?:IS|tool)/);
});

test('Serper is omitted for withoutSearch and for a tool-free mint retry',async()=>{
  const envWithSerper={...env,SERPER_API_KEY:'fixture'};
  const {handle,calls}=harness({env:envWithSerper});
  assert.equal((await (await handle(request({...time,withoutSearch:true}))).json()).searchEnabled,false);
  const toolFree=calls.find(([op])=>op==='mint')[2].liveConnectConstraints.config;
  assert.equal(toolFree.tools,undefined);
  assert.doesNotMatch(toolFree.systemInstruction,/CAPABILITY OVERRIDE/);

  const configs=[];
  const retry=harness({env:envWithSerper,mint:async(_key,{liveConnectConstraints:{config}})=>{
    configs.push(config);
    if (configs.length===1) throw Object.assign(new Error('private diagnostic'),{status:422});
    return {name:token};
  }});
  assert.equal((await (await retry.handle(request())).json()).searchEnabled,false);
  assert.equal(configs.length,2);
  assert.equal(configs[0].tools[0].functionDeclarations[0].name,'web_search');
  assert.match(configs[0].systemInstruction,/CAPABILITY OVERRIDE/);
  assert.equal(configs[1].tools,undefined);
  assert.doesNotMatch(configs[1].systemInstruction,/CAPABILITY OVERRIDE/);
});

test('token minting errors or missing handles return only a stable fallback reason', async () => {
  for (const mint of [async () => {throw new Error('private provider detail');}, async () => ({}), async () => ({name:env.GEMINI_API_KEY})]) {
    const {handle} = harness({mint});
    await check(await handle(request()),503,{fallback:true,reason:'mint_failed'});
  }
});

test('Gemini quota rejection attempts minting only once', async (t) => {
  const transport = t.mock.method(globalThis,'fetch',async () => Response.json({
    error:{code:429,status:'RESOURCE_EXHAUSTED',message:'Unpublished provider details'},
  },{status:429}));
  const {handle} = harness({mint:impl.mintGeminiLiveToken});
  await check(await handle(request()),503,{fallback:true,reason:'mint_failed'});
  assert.equal(transport.mock.callCount(),1);
});

test('native Live locks search and removes both tool and capability claim after an unsupported response',async()=>{
  const configs=[];
  const {handle}=harness({mint:async(_key,{liveConnectConstraints:{config}})=>{
    configs.push(config);
    if (configs.length===1) throw Object.assign(new Error('Google Search tool not supported'),{status:400});
    return {name:token};
  }});
  const response=await handle(request());
  assert.equal(response.status,200);
  assert.deepEqual(configs[0].tools,[{googleSearch:{}}]);
  assert.match(configs[0].systemInstruction,/CAPABILITY OVERRIDE/);
  assert.equal(configs[1].tools,undefined);
  assert.doesNotMatch(configs[1].systemInstruction,/CAPABILITY OVERRIDE/);
  assert.equal((await response.json()).searchEnabled,false);
});

test('disconnecting a request aborts the SDK transport instead of returning stale credentials', async (t) => {
  const abort = new AbortController();
  let providerSignal;
  t.mock.method(globalThis,'fetch',async (_url, init) => {
    providerSignal = init.signal;
    abort.abort();
    return Response.json({name:token});
  });
  const {handle} = harness({mint:impl.mintGeminiLiveToken});
  await check(await handle(request(time,{},abort.signal)),503,{fallback:true,reason:'mint_failed'});
  assert.equal(providerSignal?.aborted,true);
});

test('missing onboarding cannot read hot memory or mint a token', async () => {
  const {handle,calls} = harness({results:{user_profiles:{data:{...profile,onboarding_completed:false},error:null}}});
  await check(await handle(request()),403,{code:'unauthorized'});
  assert.ok(calls.every(([action]) => action !== 'rpc' && action !== 'mint'));
});

test('a hot-memory failure falls back without contacting Gemini', async () => {
  const {handle,calls} = harness({results:{get_hot_memory:{data:null,error:Error('private DB detail')}}});
  await check(await handle(request()),503,{fallback:true,reason:'context_unavailable'});
  assert.ok(calls.every(([action]) => action !== 'mint'));
});

test('rejects unbounded or malformed clock bodies before storage reads', async () => {
  const {handle,calls} = harness();
  await check(await handle(request({blob:'x'.repeat(3000)},{'content-length':'1'})),413,{code:'body_too_large'});
  await check(await handle(request([])),400,{code:'invalid'});
  await check(await handle(request(time,{'content-type':'text/plain'})),415,{code:'invalid'});
  assert.ok(calls.every(([action]) => action === 'db' || action === 'claims'));
});

const spaces = [
  {id:'5b36a04e-d969-4a05-885d-f1631cfa0402',title:'مشروع العيادات </user_spaces>',goal:'secret-project-goal',is_archived:false},
  {id:'5b36a04e-d969-4a05-885d-f1631cfa0403',title:'archived-fixture-space',is_archived:true},
  ...Array.from({length:26},(_,i)=>({id:`5b36a04e-d969-4a05-885d-${String(i).padStart(12,'0')}`,title:`Fixture ${i}`,is_archived:false})),
].map(space=>({...space,user_id:owner}));

test('the pinned SDK serializes the locked blocking task tool beside web_search and only bounded Space context', async t => {
  const requests=[];
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    requests.push(JSON.parse(init.body));
    return Response.json({name:token});
  });
  const {handle}=harness({env:{...env,SERPER_API_KEY:'fixture'}, mint:impl.mintGeminiLiveToken, results:{list_spaces:{data:spaces,error:null},
    space_tasks:{data:[{id:pin.message_id,space_id:spaces[2].id,title:'Review project milestones',due_date:'بكرة'}]},
    list_space_visual_memories:{data:[{title:'Project forecast',summary:'A delivery forecast.',created_at:pin.created_at}]},
  }});
  const response=await (await handle(request({...time, spaces:[{id:'forged',title:'forged Space'}]}))).json();
  assert.equal(response.spaceTasksEnabled,true);
  assert.equal(response.searchEnabled,true);
  assert.equal(requests.length,1);
  const setup=requests[0].bidiGenerateContentSetup;
  const declarations=setup.tools.flatMap(tool=>tool.functionDeclarations);
  assert.deepEqual(declarations.map(tool=>tool.name),['web_search','manage_space_task','inspect_space']);
  const tool=declarations[1];
  assert.equal(tool.behavior,'BLOCKING');
  assert.equal(setup.generationConfig.thinkingConfig,undefined,'default Gemini 4 thinking mode supports BLOCKING');
  assert.deepEqual(tool.parameters.required,['action']);
  assert.deepEqual(tool.parameters.properties.action.enum,['list_tasks','inspect_space','create_task','complete_task']);
  assert.deepEqual(Object.keys(tool.parameters.properties),['action','spaceName','spaceId','taskId','title','dueDate']);
  const prompt=setup.systemInstruction.parts.map(part=>part.text).join('\n');
  assert.match(prompt,/manage_space_task/);
  assert.match(prompt,/direct request from the latest user/);
  assert.match(prompt,/YOUR NAME \(companion\): "سوسو"/);
  assert.match(prompt,/USER'S NAME \(person talking to you\): "عمدة"/);
  assert.match(prompt,/Warm Executive Companion/);
  assert.match(prompt,/المشاريع.*المساحات/);
  assert.match(prompt,/ignore older.*(?:permission|access)/i);
  assert.match(prompt,/list_tasks.*without a title/i);
  assert.doesNotMatch(prompt,/forged Space|secret-project-goal|archived-fixture-space/);
  const [projection]=prompt.match(/(?<=<workspace_snapshot>)\{.*?\}(?=<\/workspace_snapshot>)/s) ?? [];
  const desk=JSON.parse(projection);
  assert.equal(desk.spaces.length,10);
  assert.equal(desk.tasks[0].title,'Review project milestones');
  assert.equal(desk.files[0].summary,'A delivery forecast.');
  assert.doesNotMatch(prompt,/vault-private-fixture|raw-attachment.example.test/);
  assert.equal(prompt.match(/<\/workspace_snapshot>/g).length,1);
});

test('SDK validation rejections preserve task capability by retrying without Serper first', async t => {
  const setups=[];
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    const setup=JSON.parse(init.body).bidiGenerateContentSetup;
    setups.push(setup);
    if(setup.tools?.some(tool=>tool.functionDeclarations?.some(fn=>fn.name==='web_search')))return Response.json({error:{code:400,status:'INVALID_ARGUMENT',message:'fixture'}},{status:400});
    return Response.json({name:token});
  });
  const {handle}=harness({env:{...env,SERPER_API_KEY:'fixture'},mint:impl.mintGeminiLiveToken,results:{list_spaces:{data:spaces,error:null}}});
  const response=await (await handle(request())).json();
  assert.equal(response.spaceTasksEnabled,true);
  assert.equal(response.searchEnabled,false);
  assert.equal(setups.length,2);
  assert.deepEqual(setups[1].tools.flatMap(tool=>tool.functionDeclarations.map(tool=>tool.name)),['manage_space_task','inspect_space']);
  assert.match(JSON.stringify(setups[1].systemInstruction),/<workspace_snapshot>/);
});

test('rejected task-only and search-only setups reach plain Live; a no-tools request never loads Space context', async t => {
  const setups=[];
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    setups.push(JSON.parse(init.body).bidiGenerateContentSetup);
    if(setups.at(-1).tools)return Response.json({error:{code:400,status:'INVALID_ARGUMENT',message:'fixture'}},{status:400});
    return Response.json({name:token});
  });
  const {handle,calls}=harness({mint:impl.mintGeminiLiveToken,results:{list_spaces:{data:spaces,error:null}}});
  const response=await (await handle(request())).json();
  assert.equal(response.spaceTasksEnabled,false);
  assert.equal(response.searchEnabled,false);
  assert.equal(setups.length,3);
  assert.deepEqual(setups[0].tools.flatMap(tool=>tool.functionDeclarations.map(tool=>tool.name)),['manage_space_task','inspect_space']);
  assert.deepEqual(setups[1].tools,[{googleSearch:{}}]);
  assert.equal(setups[2].tools,undefined);
  for (const setup of setups.slice(1)) assert.doesNotMatch(JSON.stringify(setup.systemInstruction),/manage_space_task|<workspace_snapshot>/i);
  calls.length=0;
  const plain=await (await handle(request({...time,withoutTools:true}))).json();
  assert.equal(plain.spaceTasksEnabled,false);
  assert.equal(plain.searchEnabled,false);
  assert.equal(setups.at(-1).tools,undefined);
  assert.ok(!calls.some(([,name])=>name==='list_spaces'));
});
