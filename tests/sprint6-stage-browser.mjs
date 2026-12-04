import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {chromium} from 'playwright';
import ts from 'typescript';
import {installStageProbe} from './stage-browser.mjs';

// Browser-only harness: actual components and CSS, no Next build, server, or data.
const require=createRequire(import.meta.url);
const source=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
const react=dirname(require.resolve('react'));
const reactDom=dirname(require.resolve('react-dom'));
const scheduler=dirname(require.resolve('scheduler'));
const packageCode=(dir,entry)=>readFileSync(join(dir,'cjs',`${entry}.production.js`),'utf8');
const compile=file=>ts.transpileModule(source(file),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
const modules={
  react:packageCode(react,'react'),
  'react/jsx-runtime':packageCode(react,'react-jsx-runtime'),
  'react-dom':packageCode(reactDom,'react-dom'),
  'react-dom/client':packageCode(reactDom,'react-dom-client'),
  scheduler:packageCode(scheduler,'scheduler'),
  'lucide-react':readFileSync(require.resolve('lucide-react'),'utf8'),
  stage:compile('src/components/companion-stage.tsx'),
  drawer:compile('src/components/settings-drawer.tsx'),
  '@/lib/preferences':compile('src/lib/preferences.ts'),
  '@/lib/personality':compile('src/lib/personality.ts'),
};
const chrome=process.env.CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':'');
const browser=await chromium.launch(chrome&&existsSync(chrome)?{executablePath:chrome}:{});
try {
  const context=await browser.newContext({viewport:{width:1200,height:850},reducedMotion:'reduce'});
  await installStageProbe(context);
  const page=await context.newPage();
  page.setDefaultTimeout(3000);
  await page.goto('about:blank');
  await page.setContent('<div id="root"></div><div class="onboarding"></div>');
  await page.addStyleTag({content:source('src/app/globals.css').replace(/^@(?:import|custom-variant)[^;]+;\s*/gm,'')});
  for(const file of ['companion-stage.css','personality-controls.css']){
    const scoped=new URL(`../src/components/${file}`,import.meta.url);
    if(existsSync(scoped))await page.addStyleTag({content:readFileSync(scoped,'utf8')});
  }
  await page.evaluate(modules=>{
    const nothing=()=>null;
    const cache={
      '@/app/actions':{exports:{saveCompanion:async c=>{window.savedCompanion=c;return {status:'ok'};}}},
      '@/app/biometrics':{exports:{}},
      './companion-fields':{exports:{CompanionFields:nothing}},
      './user-gender-field':{exports:{UserGenderField:nothing}},
      './pulse-settings':{exports:{PulseSettings:nothing}},
      './soul-backup':{exports:{SoulBackup:nothing}},
      './language-provider':{exports:{PreferencesControls:nothing,useLanguage:()=>({language:'en',copy:{settings:'Settings',nickname:'Nickname',save:'Save',saved:'Saved'}})}},
    };
    const load=id=>{
      if(id.endsWith('.css'))return {};
      if(!cache[id]){
        const module=cache[id]={exports:{}};
        new Function('module','exports','require','process',modules[id])(module,module.exports,load,{env:{NODE_ENV:'production'}});
      }
      return cache[id].exports;
    };
    const {createElement:h,useState}=load('react');
    const {createRoot}=load('react-dom/client');
    const {CompanionStage}=load('stage');
    const {SettingsDrawer}=load('drawer');
    const onVisualPinJump=key=>window.jumped=key;
    function Harness(){
      const [stage,setStage]=useState({});
      const [entry,setEntry]=useState('');
      const [drawer,setDrawer]=useState(false);
      window.updateStage=patch=>setStage(old=>({...old,...patch}));
      return h('div',null,h('main',{className:'room'},h(CompanionStage,{
        companionName:'Synthetic',avatarPreset:'mared_classic',auraColor:'#6366F1',moment:'The cafe',present:'Here with you',
        toggleLabel:'Toggle stage',visualPinCount:2,visualPinJumpKey:'message-6',onVisualPinJump, ...stage,
      }),h('div',{className:'conversation'},h('input',{value:entry,onChange:e=>setEntry(e.target.value),'aria-label':'Composer'}))),
      h('button',{onClick:()=>setDrawer(true)},'Open settings'),drawer?h(SettingsDrawer,{
        saved:{nickname:'QA',name:'Synthetic',userGender:'female',gender:'male',avatar:'mared_classic',aura:'#6366F1'},
        preview:c=>setStage(old=>({...old,reducedMotion:c.reducedMotion})),onSave:nothing,close:()=>setDrawer(false),
      }):null);
    }
    createRoot(document.querySelector('#root')).render(h(Harness));
  },modules);
  const stage=page.locator('.stage');
  await stage.waitFor();
  const metrics=await stage.evaluate(stage=>{
    const width=stage.offsetWidth, chat=stage.nextElementSibling.offsetWidth;
    return {ratio:width/(width+chat),orbit:stage.querySelector('.halo').getAnimations().map(a=>a.effect.getTiming().duration),transition:getComputedStyle(stage.querySelector('.orbit-ring-glow')).transitionProperty};
  });
  assert.ok(Math.abs(metrics.ratio-.33)<.005,`33% desktop stage, measured ${metrics.ratio}`);
  assert.deepEqual(metrics.orbit,[6500],'OS reduce alone retains companion ambient motion');
  assert.equal(metrics.transition,'none','OS reduce still suppresses the phase transition');
  await stage.evaluate(node=>{window.sprint6Halo=node.querySelector('.halo').getAnimations()[0];});
  const before=await page.evaluate(()=>({...window.__maredStageProbe}));
  for(const text of ['A','AB','ABC'])await page.getByRole('textbox',{name:'Composer'}).fill(text);
  const after=await page.evaluate(()=>({...window.__maredStageProbe}));
  assert.ok(after.commits>before.commits);
  assert.equal(after.renders,before.renders,'text churn does not render stage');
  await page.evaluate(()=>window.updateStage({typing:true}));
  await page.waitForFunction(()=>document.querySelector('.stage').dataset.phase==='listening');
  assert.equal(await stage.locator('[data-stage-listening]').evaluate(dot=>dot.getAnimations().some(a=>a.playState==='running')),true);
  await page.evaluate(()=>window.updateStage({isThinking:true,isStreaming:true}));
  await page.waitForFunction(()=>document.querySelector('.stage').dataset.phase==='speaking');
  assert.equal(await stage.evaluate(node=>window.sprint6Halo===node.querySelector('.halo').getAnimations()[0]),true,'phase changes leave the ambient timeline intact');
  assert.equal(await stage.locator('.stage-wave i').first().evaluate(bar=>bar.getAnimations().some(a=>a.playState==='running')),true);
  assert.equal(await stage.locator('.av-eyes').evaluate(eyes=>eyes.getAnimations().some(a=>a.playState==='running')),true);
  assert.equal(await stage.locator('.avatar-frame').evaluate(avatar=>avatar.getAnimations().some(a=>a.playState==='running')),true);
  await page.getByRole('button',{name:/open visual memories/i}).press('Enter');
  assert.equal(await page.evaluate(()=>window.jumped),'message-6');
  await page.evaluate(()=>window.updateStage({reducedMotion:true}));
  await page.waitForFunction(()=>document.querySelector('.stage').dataset.reducedMotion==='true');
  assert.equal(await stage.evaluate(node=>node.getAnimations({subtree:true}).filter(a=>a instanceof CSSAnimation).length),0,'explicit preference stops every stage loop');
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{document.documentElement.dir='rtl';window.updateStage({isCompact:true,language:'ar'});});
  await page.waitForFunction(()=>{
    const stage=document.querySelector('.stage');
    return stage.dataset.compact==='true'&&stage.getBoundingClientRect().height<90;
  });
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  const visualPin=page.getByRole('button',{name:/افتح الذاكرة البصرية/});
  assert.equal(await visualPin.count(),0,'the compact strip reserves space for the call and stage controls');
  await page.evaluate(()=>window.updateStage({isCompact:false,language:'ar'}));
  await visualPin.waitFor({state:'visible'});
  console.log('Stage verified in Chromium: 33/67, memo isolation, listening/voice/blink/float, motion override, keyed jump, compact RTL.');
  await page.getByRole('button',{name:'Open settings'}).click();
  const dialog=page.getByRole('dialog',{name:'Settings'});
  const mood=dialog.getByRole('slider',{name:'Mood',exact:true});
  await mood.waitFor();
  assert.equal(await mood.inputValue(),'45');
  assert.equal(await dialog.getByRole('slider',{name:'Honesty',exact:true}).inputValue(),'65');
  assert.equal(await dialog.getByRole('slider',{name:'Reply length',exact:true}).inputValue(),'45');
  await mood.press('End');
  const motion=dialog.getByRole('checkbox',{name:'Reduce companion motion',exact:true});
  assert.equal(await motion.isChecked(),false);
  await motion.check();
  assert.equal(await page.evaluate(()=>window.savedCompanion),undefined,'preview must not persist before Save');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();
  await dialog.getByRole('status').getByText('Saved',{exact:true}).waitFor();
  const {personalityTuner,reducedMotion}=await page.evaluate(()=>window.savedCompanion);
  assert.deepEqual({personalityTuner,reducedMotion},{personalityTuner:{mood:100,honesty:65,replyLength:45},reducedMotion:true});
  console.log('Drawer verified in Chromium: range defaults and keyboard editing, explicit motion, and atomic save payload.');
} finally {await browser.close();}
