import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const live = () => import('../src/lib/voice/geminiLiveClient.ts');
const advance = () => new Promise(resolve => setImmediate(resolve));
const audio = (data = 'AIAAAA==') => ({ inlineData: { mimeType: 'audio/pcm;rate=24000', data } });

function fixture(t, { worklet = false, addModule = async () => {} } = {}) {
  const events = { input: [], output: [], turns: [], speaking: [], failures: 0 };
  const nodes = [], sources = [], worklets = [], sockets = [];
  const node = (kind) => {
    const result = { kind, outputs: [], connect(target) { this.outputs.push(target); return target; }, disconnect() { this.outputs = []; } };
    nodes.push(result);
    return result;
  };
  class Socket {
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor(url) { this.url = new URL(url); sockets.push(this); }
    open() { this.readyState = 1; this.onopen?.(); }
    receive(message, binary = false) {
      const json = JSON.stringify(message);
      this.onmessage?.({ data: binary ? new TextEncoder().encode(json).buffer : json });
    }
    send(data) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  class Worklet {
    constructor(_context, name) {
      assert.equal(name, 'gemini-live-input');
      Object.assign(this, node('worklet'));
      this.port = { posted: [], postMessage(data) { this.posted.push(data); }, close() { this.closed = true; } };
      worklets.push(this);
    }
  }
  const globals = worklet ? { WebSocket: Socket, AudioWorkletNode: Worklet } : { WebSocket: Socket };
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
  }
  const track = { enabled: true, stop() { this.stopped = true; } };
  const stream = { getAudioTracks: () => [track] };
  const context = {
    currentTime: 2, sampleRate: 48000, destination: node('speakers'),
    close() { this.closed = true; },
    ...(worklet ? { audioWorklet: { addModule } } : {}),
    createMediaStreamSource(source) { assert.equal(source, stream); return node('mic'); },
    createGain() { return Object.assign(node('gain'), { gain: { value: 1 } }); },
    createScriptProcessor() { return node('script'); },
    createBuffer(channels, length, rate) {
      assert.equal(channels, 1);
      return { get duration() { return length / rate; }, rate, copyToChannel(samples, channel) { assert.equal(channel, 0); this.samples = [...samples]; } };
    },
    createBufferSource() {
      const source = Object.assign(node('output'), { start(at) { this.at = at; }, stop() { this.stopped = true; }, end() { this.onended?.(); } });
      sources.push(source);
      return source;
    },
  };
  const analyser = node('analyser');
  function create(createGeminiLiveClient, hooks = {}) {
    const client = createGeminiLiveClient({
      context, stream, analyser, token: 'auth_tokens/mock+/ =', model: 'gemini-test', searchEnabled: true,
      onInput: text => events.input.push(text), onOutput: text => events.output.push(text),
      onSpeaking: speaking => events.speaking.push(speaking),
      onTurn: (...turn) => events.turns.push(turn), onFailure: () => { events.failures++; },
      ...hooks,
    });
    t.after(() => client.close());
    return client;
  }
  function capture(samples = Float32Array.of(-1, -1, -1, .5, .5, .5)) {
    nodes.find(item => item.kind === 'script')?.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
  }
  function content(content) { sockets[0].receive({ serverContent: content }); }
  return { analyser, capture, content, context, create, events, nodes, sources, track, worklets, get socket() { return sockets[0]; } };
}

async function connected(t, options, hooks) {
  const { createGeminiLiveClient } = await live();
  const env = fixture(t, options), client = env.create(createGeminiLiveClient, hooks);
  const startup = client.start();
  env.socket.open();
  env.socket.receive({ setupComplete: {} }, true);
  await startup;
  return { ...env, socket: env.socket, client };
}

test('web_search posts only the public query and replies with matching Live call identity', async t => {
  const results = { answer: 'Fixture answer', items: [{ title: 'Fixture result', snippet: 'Fixture details', link: 'https://example.test' }] };
  const search = t.mock.method(globalThis, 'fetch', async () => Response.json(results));
  const { socket, content, events } = await connected(t);
  content({ inputTranscription: { text: 'private transcript context' } });
  socket.receive({ toolCall: { functionCalls: [{ id: 'search-1', name: 'web_search', args: {
    query: '  أخبار القاهرة  ', context: 'private fixture',
  } }] } }, true);
  await advance();
  assert.equal(search.mock.callCount(), 1);
  const [url, init] = search.mock.calls[0].arguments;
  assert.equal(url, '/api/search/live');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(init.body), { query: 'أخبار القاهرة', language: 'ar' });
  assert.deepEqual(socket.sent.slice(1), [{ toolResponse: { functionResponses: [{
    id: 'search-1', name: 'web_search', response: results,
  }] } }]);
  assert.equal(events.failures, 0);
});

const webSearch = (id, query='weather in Cairo') => ({ id, name: 'web_search', args: { query } });
const callTools = (socket, ...functionCalls) => socket.receive({ toolCall: { functionCalls } });
const cancelTools = (socket, ...ids) => socket.receive({ toolCallCancellation: { ids } });
const failureResponse = (id, name = 'web_search') => ({ toolResponse: { functionResponses: [{
  id, name, response: { error: 'search_unavailable' },
}] } });

const taskTool = (id, args={}) => ({ id, name:'manage_space_task', args:{action:'create_task',spaceName:'العيادات',title:'أكلم دكتور أحمد',dueDate:'بكرة',...args} });
const spokenTask = 'سجلي مهمة في مشروع العيادات إني أكلم دكتور أحمد بكرة.';
const taskReceipt = {status:'created',space:{id:'fixture-space',title:'العيادات'},task:{id:'fixture-task',title:'أكلم دكتور أحمد'}};
const taskReply = (id,response)=>({toolResponse:{functionResponses:[{id,name:'manage_space_task',response}]}});
const beginSpeech = env => { env.client.setMic(true); env.capture(); };

test('Live diagnostics emit only allowlisted tool outcomes, never call IDs, queries, titles or raw errors', async t => {
  const diagnostics=[];
  t.mock.method(globalThis,'fetch',async(path)=>path==='/api/search/live'
    ? Response.json({answer:'private mock response',items:[]})
    : Response.json({status:'space_ambiguous',spaces:[{title:'private mocked workspace'}],diagnostic:'private upstream error'},{status:409}));
  const env=await connected(t,undefined,{spaceTasksEnabled:true,onToolDiagnostic:(...event)=>diagnostics.push(event)});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Search for weather in Cairo.'}});
  callTools(env.socket,webSearch('private-search-id','weather in Cairo'),{id:'unknown',name:'unknown_tool',args:{query:'private value'}});
  await advance();
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Tell me about project Clinics.'}});
  callTools(env.socket,{id:'private-task-id',name:'inspect_space',args:{spaceName:'Clinics'}});
  await advance();
  env.content({turnComplete:true});
  callTools(env.socket,taskTool('private-not-authorized'));
  assert.deepEqual(diagnostics,[['web_search','pending'],['web_search','ok'],
    ['inspect_space','pending','inspect_space'],['inspect_space','space_ambiguous','inspect_space'],['manage_space_task','task_not_authorized','create_task']]);
});

test('10C regression: asking for open work without a project lists grouped projects, not a model-selected project', async t => {
  const listed={status:'listed',groups:[{space:{id:'fixture-space',title:'مشاريع 6 أكتوبر'},tasks:[{title:'مراجعة العرض',due_date:'بكرة'}],todoCount:2}],todoCount:2};
  const read=t.mock.method(globalThis,'fetch',async()=>Response.json({...listed,internal:'do not relay',groups:[{
    ...listed.groups[0],tasks:[{...listed.groups[0].tasks[0],id:'fixture-task-id'}],
  }]}));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'إيه المهام اللي عليا؟'}});
  callTools(env.socket,{id:'my-tasks',name:'manage_space_task',args:{action:'list_tasks',spaceName:'مشاريع القاهرة',spaceId:'22b78b00-962f-442e-9a82-ebda34c82b3a'}});
  await advance();
  assert.equal(read.mock.callCount(),1);
  const [url,init]=read.mock.calls[0].arguments;
  assert.equal(url,'/api/spaces/live-action');
  assert.equal(new Headers(init.headers).has('idempotency-key'),false);
  assert.deepEqual(JSON.parse(init.body),{action:'list_tasks'});
  assert.deepEqual(env.socket.sent.at(-1),taskReply('my-tasks',listed));
});

test('10C regression: a named checklist with a stored natural due date still returns its complete receipt', async t => {
  const listed={status:'listed',space:{id:'fixture-space',title:'مشاريع 6 أكتوبر'},tasks:[{title:'مراجعة العرض',due_date:'بكرة'}],todoCount:1};
  const read=t.mock.method(globalThis,'fetch',async()=>Response.json(listed));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'إيه مهام مشاريع ٦ أكتوبر؟'}});
  callTools(env.socket,{id:'natural-date',name:'manage_space_task',args:{action:'list_tasks',spaceName:'6 أكتوبر'}});
  await advance();
  assert.equal(read.mock.callCount(),1);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('natural-date',listed));
});

test('10C regression: a spoken project brief accepts both inspect tool names and aliased arguments', async t => {
  const inspected={status:'inspected',space:{id:'fixture-space',title:'مشاريع 6 أكتوبر'},tasks:[{title:'مراجعة العرض',due_date:'بكرة'}],todoCount:1,files:[{title:'موجز',summary:'ملخص محفوظ'}]};
  const read=t.mock.method(globalThis,'fetch',async()=>Response.json({...inspected,files:[{...inspected.files[0],path:'private.pdf',id:'hidden'}]}));
  const changed=[];
  const env=await connected(t,undefined,{spaceTasksEnabled:true,onSpaceTaskChange:id=>changed.push(id)});
  for (const name of ['inspect_space','manage_space_task']) {
    beginSpeech(env);
    env.content({inputTranscription:{text:'احكيلي عن مشروع ٦ أكتوبر.'}});
    callTools(env.socket,{id:name,name,args:{...(name==='manage_space_task'?{action:'inspect_space'}:{}),project_name:'مشاريع 6 أكتوبر'}});
    await advance();
    assert.deepEqual(env.socket.sent.at(-1),{toolResponse:{functionResponses:[{id:name,name,response:inspected}]}});
    env.content({turnComplete:true});
  }
  assert.deepEqual(read.mock.calls.map(({arguments:[,init]})=>JSON.parse(init.body)),Array(2).fill({action:'inspect_space',spaceName:'مشروع ٦ أكتوبر'}));
  assert.ok(read.mock.calls.every(({arguments:[,init]})=>!new Headers(init.headers).has('idempotency-key')));
  assert.deepEqual(changed,[]);
});

test('10C regression: conversational completion uses only the spoken title and the last validated project as a hint', async t => {
  const space={id:'329c9635-443b-444f-94e9-8037ee16cdd3',title:'مشاريع 6 أكتوبر'};
  const listed={status:'listed',space,tasks:[{title:'مراجعة العرض',due_date:null}],todoCount:1};
  const completed={status:'completed',space,task:{id:'resolved-task',title:'مراجعة العرض'}};
  const ambiguous={status:'task_ambiguous',spaces:[space,{id:'another-space',title:'مشروع القاهرة'}]};
  const request=t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const args=JSON.parse(init.body);
    return Response.json(args.action==='list_tasks'?listed:args.contextSpaceId?completed:ambiguous);
  });
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  const complete={id:'complete-in-context',name:'manage_space_task',args:{action:'complete_task',task_title:'مراجعة العرض',
    task_id:'26d07f2d-41da-4d30-a53a-c5caedbe5291',project_name:'Invented elsewhere',context_space_id:'22b78b00-962f-442e-9a82-ebda34c82b3a'}};
  beginSpeech(env);
  env.content({inputTranscription:{text:'علمي على مراجعة العرض إنها خلصت.'}});
  callTools(env.socket,{...complete,id:'no-validated-scope'});
  await advance();
  assert.equal(request.mock.callCount(),1);
  assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1].body),{action:'complete_task',title:'مراجعة العرض'});
  assert.deepEqual(env.socket.sent.at(-1),taskReply('no-validated-scope',{error:'task_ambiguous',spaces:ambiguous.spaces.map(row=>row.title)}));
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'إيه المهام في مشروع ٦ أكتوبر؟'}});
  callTools(env.socket,{id:'resolve-scope',name:'manage_space_task',args:{action:'list_tasks',project_name:'مشاريع 6 أكتوبر'}});
  await advance();
  assert.deepEqual(env.socket.sent.at(-1),taskReply('resolve-scope',listed));
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'علمي على مراجعة العرض إنها خلصت.'}});
  callTools(env.socket,complete);
  await advance();
  assert.equal(request.mock.callCount(),3);
  assert.deepEqual(JSON.parse(request.mock.calls[2].arguments[1].body),{action:'complete_task',title:'مراجعة العرض',contextSpaceId:space.id});
  assert.deepEqual(env.socket.sent.at(-1),taskReply(complete.id,completed));
});

test('a private project result cannot seed public search in this or a later turn', async t => {
  const paths=[];
  const inspected={status:'inspected',space:{id:'fixture-space',title:'Clinics'},tasks:[],todoCount:0,
    files:[{title:'Brief',summary:'confidential launch River Bed'}]};
  t.mock.method(globalThis,'fetch',async(path,init)=>{
    paths.push([path, JSON.parse(init.body)]);
    return Response.json(path==='/api/spaces/live-action'?inspected:{answer:'Weather',items:[]});
  });
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  callTools(env.socket,webSearch('snapshot-before-receipt','confidential launch River Bed'));
  await advance();
  assert.deepEqual(paths,[]);
  assert.deepEqual(env.socket.sent.at(-1),failureResponse('snapshot-before-receipt'));
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Tell me about project Clinics.'}});
  callTools(env.socket,{id:'private-brief',name:'inspect_space',args:{spaceName:'Clinics'}});
  await advance();
  callTools(env.socket,webSearch('same-turn-leak','confidential launch River Bed'));
  assert.deepEqual(env.socket.sent.at(-1),failureResponse('same-turn-leak'));
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Search for weather in Cairo.'}});
  callTools(env.socket,webSearch('next-turn-leak','confidential launch River Bed'),webSearch('spoken-public','weather in Cairo'));
  await advance();
  assert.deepEqual(paths,[['/api/spaces/live-action',{action:'inspect_space',spaceName:'project Clinics'}],
    ['/api/search/live',{query:'weather in Cairo',language:'en'}]]);
  env.content({interimInputTranscription:{text:'Stop, not that'}});
  callTools(env.socket,webSearch('stale-query','weather in Cairo'));
  await advance();
  assert.equal(paths.length,2);
  assert.deepEqual(env.socket.sent.at(-1),failureResponse('stale-query'));
});

test('completion does not treat a quoted command or a spoken project route inside a model title as authorization', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  for (const [id,spoken,title] of [
    ['quoted-completion','“Complete the task call Ahmed.”','call Ahmed'],
    ['hidden-route','Complete the task call Ahmed in project Clinics.','call Ahmed in project Clinics'],
  ]) {
    beginSpeech(env);
    env.content({inputTranscription:{text:spoken}});
    callTools(env.socket,{id,name:'manage_space_task',args:{action:'complete_task',title}});
    assert.deepEqual(env.socket.sent.at(-1),taskReply(id,{error:'task_not_authorized'}));
    env.content({turnComplete:true});
  }
  assert.equal(write.mock.callCount(),0);
});

test('a polite completion with a trailing done phrase uses the spoken project instead of global lookup', async t => {
  const response={...taskReceipt,status:'completed'};
  const request=t.mock.method(globalThis,'fetch',async()=>Response.json(response));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'ممكن تعلمي على أكلم دكتور أحمد في مشروع العيادات إنها خلصت؟'}});
  callTools(env.socket,{id:'courteous',name:'manage_space_task',args:{action:'complete_task',spaceName:'العيادات',title:'أكلم دكتور أحمد'}});
  await advance();
  assert.deepEqual(request.mock.calls.map(({arguments:[,init]})=>JSON.parse(init.body)),[
    {action:'complete_task',spaceName:'مشروع العيادات',title:'أكلم دكتور أحمد'},
  ]);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('courteous',response));
});

test('an ID-only model completion is not a spoken task title', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Complete the task call Ahmed in project Clinics.'}});
  callTools(env.socket,{id:'id-only',name:'manage_space_task',args:{action:'complete_task',spaceName:'Clinics',taskId:'22b78b00-962f-442e-9a82-ebda34c82b3a'}});
  await advance();
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('id-only',{error:'task_not_authorized'}));
});

test('a direct Egyptian Arabic voice command bridges only validated arguments and replies with a canonical receipt', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json({...taskReceipt,ok:true,alreadyExists:true,internal:'never relay'}));
  const env=await connected(t,undefined,{searchEnabled:false,spaceTasksEnabled:true});
  beginSpeech(env);
  callTools(env.socket,taskTool('task-create'));
  assert.equal(write.mock.callCount(),0,'toolCall can precede input transcription');
  env.content({inputTranscription:{text:spokenTask,languageCode:'ar-EG',startOffset:'0s',endOffset:'2.1s'}});
  await advance();
  assert.equal(write.mock.callCount(),1);
  const [url,init]=write.mock.calls[0].arguments;
  assert.equal(url,'/api/spaces/live-action');
  assert.equal(init.method,'POST');
  assert.equal(init.credentials,'same-origin');
  assert.match(new Headers(init.headers).get('idempotency-key'),/^[\da-f-]{36}$/i);
  assert.deepEqual(JSON.parse(init.body),{...taskTool('unused').args,spaceName:'مشروع العيادات'});
  assert.deepEqual(env.socket.sent.at(-1),taskReply('task-create',{...taskReceipt,alreadyExists:true}));
});

test('a documented final transcript before the tool call authorizes one write using the spoken project, not a model-selected alias', async t => {
  const changed=[];
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true,onSpaceTaskChange:id=>changed.push(id)});
  beginSpeech(env);
  env.content({inputTranscription:{text:'سجلي مهمة في المشاريع ٦ أكتوبر إني أكلم دكتور أحمد بكرة.',languageCode:'ar-EG',endOffset:'2.5s'}});
  assert.equal(write.mock.callCount(),0);
  callTools(env.socket,taskTool('6oct',{spaceName:'6 أكتوبر'}));
  await advance();
  assert.equal(write.mock.callCount(),1);
  assert.equal(JSON.parse(write.mock.calls[0].arguments[1].body).spaceName,'المشاريع ٦ أكتوبر');
  assert.deepEqual(env.socket.sent.at(-1),taskReply('6oct',taskReceipt));
  assert.deepEqual(changed,['fixture-space']);
});

test('an explicit checklist question reads only the named project, without an idempotency key or mutation event', async t => {
  const changed=[];
  const listed={status:'listed',space:{id:'fixture-space',title:'مشاريع 6 أكتوبر'},tasks:[{title:'مراجعة العرض',due_date:'2026-12-12'},{title:'اتصال',due_date:null}],todoCount:3};
  const read=t.mock.method(globalThis,'fetch',async()=>Response.json({...listed,private:'fixture',tasks:listed.tasks.map(task=>({...task,id:'not relayed'}))}));
  const env=await connected(t,undefined,{spaceTasksEnabled:true,onSpaceTaskChange:id=>changed.push(id)});
  beginSpeech(env);
  callTools(env.socket,{id:'list',name:'manage_space_task',args:{action:'list_tasks',spaceName:'6 أكتوبر'}});
  env.content({inputTranscription:{text:'إيه مهام مشاريع ٦ أكتوبر؟',languageCode:'ar-EG'}});
  await advance();
  assert.equal(read.mock.callCount(),1);
  const [url,init]=read.mock.calls[0].arguments;
  assert.equal(url,'/api/spaces/live-action');
  assert.equal(init.credentials,'same-origin');
  assert.equal(new Headers(init.headers).has('idempotency-key'),false);
  assert.deepEqual(JSON.parse(init.body),{action:'list_tasks',spaceName:'مشاريع ٦ أكتوبر'});
  assert.deepEqual(env.socket.sent.at(-1),taskReply('list',listed));
  assert.deepEqual(changed,[]);
});

test('a spoken completion with an attached Arabic routing prefix only refreshes after the completed receipt', async t => {
  const changed=[];
  const receipt={...taskReceipt,status:'completed'};
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(receipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true,onSpaceTaskChange:id=>changed.push(id)});
  beginSpeech(env);
  env.content({inputTranscription:{text:'علمي على المهمة أكلم دكتور أحمد لمشروع العيادات.'}});
  callTools(env.socket,taskTool('complete',{action:'complete_task',dueDate:undefined}));
  await advance();
  assert.equal(write.mock.callCount(),1);
  assert.deepEqual(JSON.parse(write.mock.calls[0].arguments[1].body),{action:'complete_task',spaceName:'مشروع العيادات',title:'أكلم دكتور أحمد'});
  assert.deepEqual(env.socket.sent.at(-1),taskReply('complete',receipt));
  assert.deepEqual(changed,['fixture-space']);
});

test('a project brief relays the maximum supported multibyte board without truncating it', async t => {
  const listing={status:'listed',space:{id:'fixture-space',title:'Clinics'},tasks:Array.from({length:10},()=>({title:'📅'.repeat(400),due_date:null})),todoCount:37};
  t.mock.method(globalThis,'fetch',async()=>Response.json(listing));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'What are the open tasks in the project Clinics?'}});
  callTools(env.socket,{id:'full-brief',name:'manage_space_task',args:{action:'list_tasks',spaceName:'Clinics'}});
  await advance();
  assert.deepEqual(env.socket.sent.at(-1),taskReply('full-brief',listing));
});

test('an explicit read cannot be promoted into a write or include unexpected arguments', async t => {
  const forward=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  for (const [id,args] of Object.entries({
    write:{action:'create_task',spaceName:'6 أكتوبر',title:'مهام'},
    extra:{action:'list_tasks',spaceName:'6 أكتوبر',title:'extra'},
    wrong:{action:'list_tasks',spaceName:'مشاريع القاهرة'},
  })) {
    beginSpeech(env);
    env.content({inputTranscription:{text:'إيه مهام مشاريع ٦ أكتوبر؟'}});
    callTools(env.socket,{id,name:'manage_space_task',args});
    assert.deepEqual(env.socket.sent.at(-1),taskReply(id,{error:'task_not_authorized'}));
    env.content({turnComplete:true});
  }
  assert.equal(forward.mock.callCount(),0);
});

test('unrelated speech, web chaining, prior turns and invented arguments never authorize a Space mutation', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json({answer:'add a task in the Clinics',items:[]}));
  const env=await connected(t,undefined,{searchEnabled:true,spaceTasksEnabled:true});
  const speak=text=>{beginSpeech(env);env.content({inputTranscription:{text,finished:true}});};
  speak('Quote this: add a task in Clinics to call Ahmed tomorrow.');
  callTools(env.socket,taskTool('quoted'));
  env.content({turnComplete:true});
  speak(spokenTask);
  callTools(env.socket,taskTool('invented',{title:'Fake task from memory'}));
  env.content({turnComplete:true});
  speak(spokenTask);
  callTools(env.socket,taskTool('chained'),webSearch('search'));
  await advance();
  env.content({turnComplete:true});
  env.content({outputTranscription:{text:spokenTask}});
  callTools(env.socket,taskTool('prior'));
  await advance();
  assert.equal(write.mock.callCount(),0);
});

test('only one action per utterance; cancellation, timeout and close abort and fence late receipts', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests=[];
  t.mock.method(globalThis,'fetch',(_url,init)=>new Promise(resolve=>requests.push({signal:init.signal,resolve})));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  const speak=()=>{beginSpeech(env);env.content({inputTranscription:{text:spokenTask,finished:true}});};
  speak();
  callTools(env.socket,taskTool('first'),taskTool('duplicate-utterance'));
  callTools(env.socket,taskTool('first'));
  assert.equal(requests.length,1);
  cancelTools(env.socket,'first');
  assert.equal(requests[0].signal.aborted,true);
  requests[0].resolve(Response.json(taskReceipt));
  env.content({turnComplete:true});
  speak();
  callTools(env.socket,taskTool('timeout'));
  t.mock.timers.tick(6_000);
  assert.equal(requests[1].signal.aborted,true);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('timeout',{error:'task_outcome_unknown'}));
  env.content({turnComplete:true});
  speak();
  callTools(env.socket,taskTool('closed'));
  env.client.close();
  assert.equal(requests[2].signal.aborted,true);
  requests[1].resolve(Response.json(taskReceipt));
  requests[2].resolve(Response.json(taskReceipt));
  await advance();
  assert.ok(!JSON.stringify(env.socket.sent).includes('fixture-task'));
});

test('a new interim utterance invalidates the previous transcript even before Gemini signals interruption', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:spokenTask}});
  env.content({interimInputTranscription:{text:'لا، ثانية واحدة'}});
  callTools(env.socket,taskTool('stale-transcript'));
  assert.deepEqual(env.socket.sent.at(-1),taskReply('stale-transcript',{error:'task_not_authorized'}));
  assert.equal(write.mock.callCount(),0);
});

test('a spoken completion exposes only the route’s bounded clarification options', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json({status:'space_not_found',spaces:[
    {id:'never relay id',title:'Clinic Ops',goal:'never relay goal'}, {id:'two',title:'Clinic Launch'},
  ],diagnostic:'never relay diagnostic'},{status:404}));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Complete the task call Ahmed in the project Clinics.',finished:true}});
  callTools(env.socket,{id:'completion',name:'manage_space_task',args:{action:'complete_task',spaceName:'Clinics',title:'call Ahmed'}});
  await advance();
  assert.equal(write.mock.callCount(),1);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('completion',{error:'space_not_found',spaces:['Clinic Ops','Clinic Launch']}));
});

test('a project mentioned inside task text is not authorization to write to that project', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:'Add a task to call Ahmed about project Clinics.',finished:true}});
  callTools(env.socket,taskTool('mentioned',{spaceName:'Clinics',title:'call Ahmed',dueDate:undefined}));
  await advance();
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('mentioned',{error:'task_not_authorized'}));
});

test('a model cannot shorten a spoken project or task name or invent a due date', async t => {
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  const input='Add a task to call Ahmed Hassan in Clinics West.';
  for(const [id,args] of Object.entries({project:{spaceName:'Clinics',title:'call Ahmed Hassan'},
    title:{spaceName:'Clinics West',title:'call Ahmed'}, due:{spaceName:'Clinics West',title:'call Ahmed Hassan',dueDate:'tomorrow'}})) {
    beginSpeech(env);
    env.content({inputTranscription:{text:input,finished:true}});
    callTools(env.socket,taskTool(id,{dueDate:undefined,...args}));
    assert.deepEqual(env.socket.sent.at(-1),taskReply(id,{error:'task_not_authorized'}));
    env.content({turnComplete:true});
  }
  assert.equal(write.mock.callCount(),0);
});

test('partial transcripts, native grounding and server interruption do not allow a task write', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({interimInputTranscription:{text:spokenTask}});
  callTools(env.socket,taskTool('partial'));
  t.mock.timers.tick(800);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('partial',{error:'task_not_authorized'}));
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:spokenTask,finished:true},groundingMetadata:{searchEntryPoint:{}}});
  callTools(env.socket,taskTool('grounded'));
  assert.deepEqual(env.socket.sent.at(-1),taskReply('grounded',{error:'task_not_authorized'}));
  env.content({turnComplete:true});
  beginSpeech(env);
  callTools(env.socket,taskTool('interrupted'));
  env.content({interrupted:true,inputTranscription:{text:spokenTask,finished:true}});
  t.mock.timers.tick(800);
  assert.equal(write.mock.callCount(),0);
});

test('an explicit unfinished transcript cannot authorize a write', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:spokenTask,finished:false}});
  callTools(env.socket,taskTool('unfinished'));
  t.mock.timers.tick(800);
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('unfinished',{error:'task_not_authorized'}));
});

test('late transcription after a no-output turn cannot authorize a tool in the next turn', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const write=t.mock.method(globalThis,'fetch',async()=>Response.json(taskReceipt));
  const env=await connected(t,undefined,{spaceTasksEnabled:true});
  beginSpeech(env);
  env.content({turnComplete:true});
  beginSpeech(env);
  env.content({inputTranscription:{text:spokenTask,finished:true}});
  callTools(env.socket,taskTool('late'));
  t.mock.timers.tick(800);
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual(env.socket.sent.at(-1),taskReply('late',{error:'task_not_authorized'}));
});

test('cancels matching search IDs and aborts all remaining searches on close', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise(resolve => requests.push({ signal: init.signal, resolve })));
  const { client, socket, events } = await connected(t);
  callTools(socket, webSearch('cancel-me'), webSearch('keep-open'));
  assert.equal(requests.length, 2);
  cancelTools(socket, 'cancel-me', 'unknown-id');
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal.aborted, false);
  requests[0].resolve(Response.json({ answer: 'late', items: [] }));
  await advance();
  assert.equal(socket.sent.length, 1);
  client.close();
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve(Response.json({ answer: 'late again', items: [] }));
  await advance();
  assert.equal(socket.sent.length, 1);
  assert.equal(events.failures, 0);
});

test('bounds concurrent searches and rejects unknown, invalid and replayed calls without forwarding', async t => {
  const mock = t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  const { socket } = await connected(t);
  callTools(socket, webSearch('first'), webSearch('second'), webSearch('third'),
    { id: 'other', name: 'external_tool', args: { query: 'not allowed' } }, webSearch('oversize', 'a'.repeat(501)));
  callTools(socket, webSearch('first'));
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(socket.sent.slice(1), [failureResponse('third'), failureResponse('other','external_tool'), failureResponse('oversize')]);
});

test('deadlines respond with a generic error and abort even if HTTP never settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', (_url, init) => { signal = init.signal; return new Promise(() => {}); });
  const { socket, events } = await connected(t);
  callTools(socket, webSearch('stalled'));
  t.mock.timers.tick(6_000);
  assert.equal(signal.aborted, true);
  assert.deepEqual(socket.sent.slice(1), [failureResponse('stalled')]);
  assert.equal(events.failures, 0);
});

test('HTTP errors return no diagnostics or provider payload', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ diagnostic: 'private HTTP payload' }, { status: 429 }));
  const { socket, events } = await connected(t);
  callTools(socket, webSearch('rate-limited'));
  await advance();
  assert.deepEqual(socket.sent.slice(1), [failureResponse('rate-limited')]);
  assert.equal(events.failures, 0);
});

test('oversized HTTP responses are discarded before parsing even without Content-Length', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ answer: 'x'.repeat(40_000), items: [] }));
  const { socket } = await connected(t);
  callTools(socket, webSearch('oversize-result'));
  await advance();
  assert.deepEqual(socket.sent.slice(1), [failureResponse('oversize-result')]);
});

test('an explicitly tool-free session cannot forward model requests', async t => {
  const search = t.mock.method(globalThis, 'fetch', async () => Response.json({ answer: 'unexpected', items: [] }));
  const { socket } = await connected(t, undefined, { searchEnabled: false });
  callTools(socket, webSearch('disabled'));
  await advance();
  assert.equal(search.mock.callCount(), 0);
  assert.equal(socket.sent.length, 1);
});

test('native PCM stays queued on the shared output gain rather than bypassing private volume', async t => {
  const output = { gain: { value: .28 } };
  const env = await connected(t, undefined, { output });
  env.content({ modelTurn: { parts: [audio(), audio()] } });
  const [first, second] = env.sources;
  assert.deepEqual(first.outputs, [output, env.analyser]);
  assert.deepEqual(second.outputs, [output, env.analyser]);
  assert.equal(second.at, first.at + first.buffer.duration);
  assert.deepEqual(env.analyser.outputs, []);
  assert.ok(env.nodes.filter(node => node.outputs.includes(env.context.destination)).every(node => node.gain?.value === 0));
});

test('uses constrained v1beta setup and sends mic PCM only after setupComplete and unmute', async t => {
  const { createGeminiLiveClient } = await live();
  const env = fixture(t), client = env.create(createGeminiLiveClient);
  let ready = false;
  const start = client.start().then(() => { ready = true; });
  env.socket.open();
  await advance();
  env.capture();
  assert.equal(ready, false);
  assert.equal(env.socket.url.origin, 'wss://generativelanguage.googleapis.com');
  assert.equal(env.socket.url.pathname, '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained');
  assert.equal(env.socket.url.searchParams.get('access_token'), 'auth_tokens/mock+/ =');
  assert.deepEqual(env.socket.sent, [{ setup: { model: 'models/gemini-test' } }]);
  client.setMic(true);
  env.capture();
  assert.equal(env.socket.sent.length, 1);
  env.socket.receive({ setupComplete: {} }, true);
  await start;
  env.capture();
  assert.deepEqual(env.socket.sent[1], { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AIAAQA==' } } });
  client.setMic(false);
  client.finishInput();
  env.capture();
  assert.deepEqual(env.socket.sent.slice(2), [{ realtimeInput: { audioStreamEnd: true } }]);
  assert.equal(env.track.enabled, true, 'track belongs to caller');
  client.setMic(true);
  env.capture();
  client.finishInput();
  assert.deepEqual(env.socket.sent[4], { realtimeInput: { audioStreamEnd: true } });
});

test('schedules 24 kHz audio gaplessly without routing mic to speakers and completes after playback', async t => {
  const env = await connected(t);
  env.content({ inputTranscription: { text: 'أهلًا' }, outputTranscription: { text: 'أنا' }, modelTurn: { parts: [audio()] } });
  env.content({ inputTranscription: { text: ' بيك' }, outputTranscription: { text: ' سامعاك' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  assert.deepEqual(env.events.input, ['أهلًا', 'أهلًا بيك']);
  assert.deepEqual(env.events.output, ['أنا', 'أنا سامعاك']);
  assert.deepEqual(env.events.speaking, [true]);
  assert.deepEqual(env.events.turns, []);
  const [first, second] = env.sources;
  assert.equal(first.buffer.rate, 24000);
  assert.deepEqual(first.buffer.samples, [-1, 0]);
  assert.equal(second.at, first.at + first.buffer.duration);
  assert.deepEqual(first.outputs, [env.context.destination, env.analyser]);
  assert.deepEqual(env.analyser.outputs, []);
  const micGate = env.nodes.find(item => item.kind === 'mic').outputs[0];
  assert.ok(micGate.outputs.includes(env.analyser));
  const silent = env.nodes.find(item => item.kind === 'script').outputs[0];
  assert.equal(silent.gain.value, 0);
  assert.deepEqual(silent.outputs, [env.context.destination]);
  first.end();
  assert.deepEqual(env.events.turns, []);
  second.end();
  assert.deepEqual(env.events.speaking, [true, false]);
  assert.deepEqual(env.events.turns, [['أهلًا بيك', 'أنا سامعاك']]);
  env.content({ turnComplete: true });
  assert.equal(env.events.turns.length, 1);
});

test('manual barge-in drops old audio and captions only until turnComplete', async t => {
  const env = await connected(t);
  env.content({ inputTranscription: { text: 'old' }, outputTranscription: { text: 'partial' }, modelTurn: { parts: [audio(), audio()] } });
  env.client.interrupt();
  assert.ok(env.sources.every(source => source.stopped));
  assert.deepEqual(env.events.speaking, [true, false]);
  env.content({ interrupted: true, inputTranscription: { text: 'new' }, outputTranscription: { text: 'ignored' }, modelTurn: { parts: [audio()] } });
  env.content({ outputTranscription: { text: 'drop also at boundary' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  assert.equal(env.sources.length, 2);
  assert.ok(!env.events.output.includes('ignored'));
  assert.deepEqual(env.events.turns, []);
  env.content({ outputTranscription: { text: 'next' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  env.sources.at(-1).end();
  assert.deepEqual(env.events.turns, [['new', 'next']]);
});

test('server interruption flushes queued audio even when the interruption includes additional content', async t => {
  const env = await connected(t);
  env.content({ inputTranscription: { text: 'old' }, outputTranscription: { text: 'partial' }, modelTurn: { parts: [audio()] } });
  env.content({ interrupted: true, turnComplete: true, outputTranscription: { text: 'ignore' }, modelTurn: { parts: [audio()] } });
  assert.equal(env.sources.length, 1);
  assert.equal(env.sources[0].stopped, true);
  assert.deepEqual(env.events.turns, []);
  env.content({ inputTranscription: { text: 'new' }, outputTranscription: { text: 'next' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  env.sources.at(-1).end();
  assert.deepEqual(env.events.turns, [['new', 'next']]);
});

test('barge-in after server completion discards undrained audio without blocking the next turn', async t => {
  const env = await connected(t);
  env.content({ inputTranscription: { text: 'old' }, outputTranscription: { text: 'interrupted' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  const stoppedCallback = env.sources[0].onended;
  env.client.interrupt();
  stoppedCallback();
  assert.equal(env.sources[0].stopped, true);
  assert.deepEqual(env.events.turns, []);
  env.content({ inputTranscription: { text: 'new' }, outputTranscription: { text: 'next' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  env.sources.at(-1).end();
  assert.deepEqual(env.events.turns, [['new', 'next']]);
});

test('publishes a late input transcript before allowing persistence', async t => {
  const { createGeminiLiveClient } = await live();
  const env = fixture(t);
  const client = env.create(createGeminiLiveClient, { onInput: () => client.close() });
  const ready = client.start();
  env.socket.open();
  env.socket.receive({ setupComplete: {} });
  await ready;
  env.content({ outputTranscription: { text: 'reply' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  env.sources[0].end();
  env.content({ inputTranscription: { text: 'rejected by caller' } });
  assert.deepEqual(env.events.turns, []);
});

test('interim input revisions update captions but persistence waits for final input', async t => {
  const env = await connected(t);
  env.content({ interimInputTranscription: { text: 'يون' } });
  env.content({ interimInputTranscription: { text: 'يوم جميل' } });
  env.content({ outputTranscription: { text: 'رد' }, modelTurn: { parts: [audio()] }, turnComplete: true });
  env.sources[0].end();
  assert.deepEqual(env.events.input, ['يون', 'يوم جميل']);
  assert.deepEqual(env.events.turns, []);
  env.content({ inputTranscription: { text: 'يوم جميل' } });
  assert.deepEqual(env.events.turns, [['يوم جميل', 'رد']]);
});

test('backpressure fails once, clears playback and detaches resources without stopping caller media', async t => {
  const env = await connected(t);
  env.client.setMic(true);
  env.content({ modelTurn: { parts: [audio()] } });
  const lateFailure = env.socket.onclose;
  env.socket.bufferedAmount = 64 * 1024;
  env.capture();
  lateFailure();
  assert.equal(env.socket.sent.length, 1);
  assert.equal(env.events.failures, 1);
  assert.equal(env.socket.readyState, 3);
  assert.equal(env.sources[0].stopped, true);
  assert.equal(env.nodes.find(item => item.kind === 'script').onaudioprocess, null);
  assert.ok(env.nodes.every(node => node.outputs.length === 0));
  assert.equal(env.track.stopped, undefined);
  assert.equal(env.context.closed, undefined);
});

test('times out waiting for setupComplete and never emits duplicate fallback', async t => {
  const { createGeminiLiveClient } = await live();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = fixture(t), client = env.create(createGeminiLiveClient);
  const start = client.start();
  env.socket.open();
  const queuedClose = env.socket.onclose;
  t.mock.timers.tick(10_000);
  await assert.rejects(start, /Gemini Live/);
  queuedClose();
  assert.equal(env.events.failures, 1);
});

test('caller close cancels startup without fallback and ignores delayed worklet setup', async t => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const { createGeminiLiveClient } = await live();
  const env = fixture(t, { worklet: true, addModule: () => ready });
  const client = env.create(createGeminiLiveClient);
  const start = client.start();
  env.socket.open();
  env.socket.receive({ setupComplete: {} });
  await advance();
  client.close();
  await assert.rejects(start, /Gemini Live/);
  release();
  await advance();
  assert.equal(env.worklets.length, 0);
  assert.equal(env.events.failures, 0);
});

test('worklet never sends stale PCM across a rapid mute/unmute', async t => {
  const env = await connected(t, { worklet: true });
  const processor = env.worklets[0];
  const packet = () => Float32Array.of(1, 1, 1);
  assert.equal(env.nodes.some(node => node.kind === 'script'), false);
  env.client.setMic(true);
  const first = processor.port.posted.at(-1);
  env.client.setMic(false);
  env.client.setMic(true);
  const second = processor.port.posted.at(-1);
  assert.notEqual(first.generation, second.generation);
  processor.port.onmessage({ data: { generation: first.generation, samples: packet() } });
  assert.equal(env.socket.sent.length, 1);
  processor.port.onmessage({ data: { generation: second.generation, samples: packet() } });
  assert.equal(env.socket.sent.length, 2);
  env.client.close();
  assert.equal(processor.port.onmessage, null);
  assert.equal(processor.port.closed, true);
  assert.equal(env.events.failures, 0);
});

test('blocked worklet module falls back to ScriptProcessor capture', async t => {
  const env = await connected(t, { worklet: true, addModule: async () => { throw new Error('blocked'); } });
  env.client.setMic(true);
  env.capture();
  assert.equal(env.socket.sent.length, 2);
  assert.equal(env.worklets.length, 0);
});

test('the actual worklet discards muted samples and never writes mic audio to output', async () => {
  let Processor;
  const posted = [];
  const source = await readFile(new URL('../public/voice/gemini-live-input.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    AudioWorkletProcessor: class { port = { postMessage: value => posted.push(value) }; },
    registerProcessor: (name, implementation) => { assert.equal(name, 'gemini-live-input'); Processor = implementation; },
    sampleRate: 16000,
  });
  const worklet = new Processor();
  const run = (length, fill, other = fill) => {
    const output = new Float32Array(length);
    worklet.process([[new Float32Array(length).fill(fill), new Float32Array(length).fill(other)]], [[output]]);
    assert.ok(output.every(value => value === 0));
  };
  run(1024, .9);
  assert.equal(posted.length, 0);
  worklet.port.onmessage({ data: { active: true, generation: 1 } });
  run(128, .9);
  worklet.port.onmessage({ data: { active: false, generation: 2 } });
  run(1024, .9);
  worklet.port.onmessage({ data: { active: true, generation: 3 } });
  run(1024, .1, .4);
  assert.ok(posted.length > 0);
  assert.ok(posted.every(({ generation, samples }) => generation === 3 && samples.every(value => value === .25)));
});
