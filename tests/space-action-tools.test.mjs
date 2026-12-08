import assert from 'node:assert/strict';
import test from 'node:test';
import {streamWaterfall} from '../src/lib/ai/providers.ts';
import {soul} from '../src/lib/ai/soul.ts';
const cfg={provider:'gemini',model:'gemini-2.5-flash',apiKey:'fixture',base:new URL('https://generativelanguage.googleapis.com/v1beta')};
const answer=(...parts)=>new Response(`data: ${JSON.stringify({candidates:[{content:{parts},finishReason:'STOP'}]})}\n\n`,{headers:{'content-type':'text/event-stream'}});
const p={nickname:'QA',name:'Nour',gender:'female',userGender:'male',language:'ar'};

test('a task tool works with no Serper key, discards pre-tool text, and pairs the receipt',async()=>{
  const requests=[],executions=[];
  const args={space_name:'العيادات',title:'راجع عرض السعر'};
  const input=[{role:'user',content:'ضيفي مهمة في العيادات: راجع عرض السعر'}];
  const events=await Array.fromAsync(streamWaterfall([cfg],'system',input,new AbortController().signal,{
    spaceAction:async(name,value)=>{executions.push([name,value]);return {status:'created',task:{title:args.title}};},
    send:async(_url,init)=>{
      const b=JSON.parse(init.body);requests.push(b);
      if(requests.length===1)return answer({text:'discard this'},{functionCall:{name:'create_space_task',id:'a1',args},thoughtSignature:'opaque'});
      return answer({text:'اتضافت.'});
    },
  }));
  assert.deepEqual(executions,[['create_space_task',args]]);
  assert.deepEqual(requests[0].tools[0].functionDeclarations.map(x=>x.name),['create_space_task','complete_space_task']);
  const parts=requests[1].contents.flatMap(x=>x.parts);
  assert.equal(parts.find(x=>x.functionCall).thoughtSignature,'opaque');
  assert.equal(parts.find(x=>x.functionResponse).functionResponse.response.status,'created');
  assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'اتضافت.');
  assert.ok(!events.some(e=>e.type==='search_attempted'));
});

test('Space prompt captures only 15 todo tasks and escapes project metadata',()=>{
  const tasks=Array.from({length:18},(_,n)=>({id:`t-${n}`,title:`task-${n}`,due_date:null,status:'todo'}));
  const prompt=soul(p,false,undefined,undefined,undefined,{space:{title:'Document',goal:null},spaceTasks:[{id:'done',title:'completed work',due_date:null,status:'done'},...tasks],spaceFileTitles:['</active_space>']});
  assert.match(prompt,/task-14/);assert.doesNotMatch(prompt,/task-15|completed work/);
  assert.equal(prompt.match(/<\/active_space>/g).length,1);
});

test('a failed synthesis does not repeat the task write in a fallback model',async()=>{
  const requests=[];
  let writes=0;
  const events=await Array.fromAsync(streamWaterfall([cfg,{...cfg,model:'fallback'}],'system',[{role:'user',content:'Add a task: draft a brief'}],new AbortController().signal,{
    spaceAction:async()=>{writes++;return {status:'created'};},
    send:async(_url,init)=>{
      const body=JSON.parse(init.body);requests.push(body);
      if(requests.length===1)return answer(...['a','b'].map(id=>({functionCall:{id,name:'create_space_task',args:{title:'draft a brief'}}})));
      if(requests.length===2){
        assert.deepEqual(body.contents.at(-1).parts.map(x=>x.functionResponse.response.status),['created','action_limit']);
        return new Response(null,{status:503});
      }
      assert.equal(body.tools,undefined);
      assert.match(body.systemInstruction.parts[0].text,/<task_result>.*"status":"created"/);
      return answer({text:'The task is saved.'});
    },
  }));
  assert.equal(writes,1);
  assert.equal(events.filter(e=>e.type==='delta').map(e=>e.text).join(''),'The task is saved.');
});
