import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMemory } from '../src/lib/memory/extract.ts';
import { vaultPlaceholders } from '../src/lib/memory/vault.ts';

test('bounded recent dialogue can resolve explicit ownership without forwarding vault turns',async()=>{
  const recent=[{role:'assistant',content:'too old for context'},{role:'user',content:vaultPlaceholders.en.user},{role:'assistant',content:vaultPlaceholders.en.assistant},{role:'user',content:'Please read this CV.'},{role:'assistant',content:'The CV describes telecom project management.'}];
  const patch=await extractMemory({language:'ar',userText:'السيرة دي بتاعتي وأنا اشتغلت في المجال ده',recent},async ({system,prompt})=>{
    const parsed=JSON.parse(prompt);
    if(!Array.isArray(parsed.recent_messages))return {};
    if(!/explicitly confirms/.test(system)||parsed.recent_messages.length!==2||parsed.recent_messages[1]?.content!==recent[4].content)return {};
    return {bio_summary:'يعمل في إدارة مشروعات الاتصالات.'};
  });
  assert.deepEqual(patch,{bio_summary:'يعمل في إدارة مشروعات الاتصالات.'});
});

const extract = (language, value, userText = 'I am building a tool for my team.') =>
  extractMemory({language,userText},async () => value);

test('extractor passes the preferred language explicitly, independently of the user text',async () => {
  for (const language of ['ar','en']) {
    const preference=language==='ar'?'الردود المختصرة':'Short replies';
    let request;
    const patch=await extractMemory({language,userText:'I prefer short replies / بحب الردود المختصرة'},async input=>{
      request=input;
      return JSON.stringify({preferences:[preference]});
    });
    assert.equal(JSON.parse(request.prompt).preferred_language,language);
    assert.match(request.system,/preferred_language/);
    assert.deepEqual(patch,{preferences:[preference]});
  }
});

test('Arabic mode filters every prose field individually, leaving SQL tokens and named entities intact',async () => {
  const patch=await extract('ar',{
    bio_summary:'Builds tools for a team',vibe_style:'Direct and brief',life_pace:'calm',
    core_traits:{focus:'Deep work',tooling:'يستخدم TypeScript'},
    preferences:['Short replies','ردود مختصرة'],
    open_loops:[{topic:'Ship the team tool'},{topic:'إطلاق أداة الفريق',context:'Needs feedback',status:'open'},
      {topic:'تطوير أداة للفريق',context:'بيجرّبها مع زمايله',status:'resolved'}],
    blind_spots:[{area:'Too many meetings'},{area:'صعوبة ترتيب الأولويات',priority:3,resolved:false}],
  });
  assert.deepEqual(patch,{
    life_pace:'calm',core_traits:{tooling:'يستخدم TypeScript'},preferences:['ردود مختصرة'],
    open_loops:[{topic:'إطلاق أداة الفريق',status:'open'},
      {topic:'تطوير أداة للفريق',context:'بيجرّبها مع زمايله',status:'resolved'}],
    blind_spots:[{area:'صعوبة ترتيب الأولويات',priority:3,resolved:false}],
  });
});

test('English mode accepts localized prose even when the turn is in Arabic',async () => {
  const patch=await extract('en','```json\n'+JSON.stringify({
    bio_summary:'Builds developer tools',vibe_style:'Direct and brief',life_pace:'balanced',
    core_traits:{focus:'التركيز العميق'},preferences:['ردود مختصرة'],
    open_loops:[{topic:'إطلاق الأداة'},{topic:'Ship the tool',context:'يجمع الآراء',status:'open'}],
    blind_spots:[{area:'صعوبة ترتيب الأولويات'}],
  })+'\n```','أنا بعمل أدوات للمطورين.');
  assert.deepEqual(patch,{bio_summary:'Builds developer tools',vibe_style:'Direct and brief',life_pace:'balanced',
    open_loops:[{topic:'Ship the tool',status:'open'}]});
  assert.equal(await extract('en',{bio_summary:'بيعمل أدوات للمطورين'}),null);
});

test('a name in the preferred script does not pass otherwise foreign prose',async () => {
  assert.equal(await extract('ar',{bio_summary:'Builds tools for أحمد and his team.'}),null);
  assert.equal(await extract('en',{bio_summary:'بيستخدم TypeScript في شغله كل يوم.'}),null);
  const ar={core_traits:{tooling:'بيستخدم Visual Studio Code'}};
  const en={bio_summary:'Builds tools with أحمد منصور.'};
  assert.deepEqual(await extract('ar',ar),ar);
  assert.deepEqual(await extract('en',en),en);
});

test('bio rejects chat recaps and transient dates without discarding a valid preference',async () => {
  for (const [language,bio_summary,preference] of [
    ['en','Builds tools and asked about the rain in this chat.','Short replies'],
    ['en','Today is November 28, 2026. Builds tools.','Short replies'],
    ['en','Builds tools. Had a call on 2026-11-28.','Short replies'],
    ['en','Builds tools. Had a call on 28 November.','Short replies'],
    ['ar','بيعمل أدوات واتكلمنا عن المطر في المحادثة دي.','ردود مختصرة'],
    ['ar','بيعمل أدوات وعنده اجتماع النَّهارده.','ردود مختصرة'],
    ['ar','بيعمل أدوات وكان عنده اجتماع يوم ٢٨ نوفمبر.','ردود مختصرة'],
  ]) {
    assert.deepEqual(await extract(language,{bio_summary,preferences:[preference]}),{preferences:[preference]},bio_summary);
  }
});

test('bio can retain enduring facts with a year, and projects can retain a deadline',async () => {
  const value={bio_summary:'Founded a studio in 2020 and builds tools for designers.',
    open_loops:[{topic:'Launch a design tool',context:'Planning the beta for November 28.'}]};
  assert.deepEqual(await extract('en',value),value);
});

test('passing news, weather and trivia do not become open loops',async () => {
  const preferences=['Short replies'];
  assert.deepEqual(await extract('en',{preferences,open_loops:[
    {topic:'Latest tech news'},
    {topic:'Check the weather in Cairo tomorrow'},
    {topic:'Find out who won the match'},
    {topic:'What is the capital of Brazil?'},
    {topic:'Follow up',context:'Trivia question: tallest building in the world'},
  ]}),{preferences});
  assert.equal(await extract('ar',{open_loops:[
    {topic:'متابعة آخر أخبار التكنولوجيا'},
    {topic:'متابعة حالة الطقس في القاهرة بكرة'},
    {topic:'مين كسب الماتش؟'},
    {topic:'ما هي عاصمة البرازيل؟'},
    {topic:'سؤال ثقافي: أكبر محيط في العالم'},
  ]}),null);
  assert.equal(await extract('en',{open_loops:[
    {topic:'Follow up on today’s headlines'},
    {topic:'Weather update'},
  ]}),null);
});

test('projects, dilemmas and career goals survive topical overlap',async () => {
  for (const [language,open_loops] of [
    ['en',[
      {topic:'Build a weather forecast tool',context:'Using it in our outdoor club.'},
      {topic:'Decide whether to take a role in a news team',context:'Comparing the offer with freelance work.'},
      {topic:'Organize a trivia night',context:'Raising money for our club.'},
      {topic:'Earn a data engineering certificate'},
      {topic:'Ship the field-testing kit',context:'Check the weather before testing outdoors.'},
    ]],
    ['ar',[
      {topic:'تطوير تطبيق للطقس للنادي'},
      {topic:'اختيار بين وظيفة في الأخبار والعمل الحر'},
      {topic:'تنظيم مسابقة معلومات عامة للنادي'},
    ]],
  ]) assert.deepEqual(await extract(language,{open_loops}),{open_loops});
});
