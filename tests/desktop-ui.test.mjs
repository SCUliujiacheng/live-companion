import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {selectCommittedAIMode} from '../scripts/desktop-smoke-helpers.mjs';
const require=createRequire(import.meta.url);
let playwright;
try{playwright=require('playwright');}catch{/* Optional browser regressions. */}

async function openDesktop({reject=false,inconsistent=false,connected=false,openProSettings=true}={}){
  const browser=await playwright.chromium.launch({headless:true,...(process.env.LIVE_COMPANION_BROWSER?{executablePath:process.env.LIVE_COMPANION_BROWSER}:{})});
  try{
    const page=await browser.newPage();
    const paths=['desktop/ui/index.html','desktop/ui/app.js','desktop/ui/app.css','extension/sidepanel.js','extension/sidepanel.css','extension/core/settings.js','extension/audio/capture.js','extension/audio/wav.js'];
    const resources=new Map(await Promise.all(paths.map(async path=>[`/${path}`,{contentType:path.endsWith('.html')?'text/html':path.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(`../${path}`,import.meta.url),'utf8')}])));
    await page.route('**/*',route=>{
      const url=new URL(route.request().url()),resource=url.origin==='https://desktop.test'&&resources.get(url.pathname);
      return resource?route.fulfill(resource):route.abort('blockedbyclient');
    });
    await page.addInitScript(({reject,inconsistent,connected})=>{
      let ai={mode:'chatgpt-local',chatgpt:{connected,sharing:connected,models:connected?[{id:'fixture',name:'测试模型'}]:[]},speech:{cached:true,status:'ready'}};
      let state={status:'idle',room:null,mode:'review',sentCount:0,events:[],logs:[],pending:null};
      let settings;
      const fixture=window.__desktopTest={switches:0,rooms:[],actions:[]};
      window.desktopAPI={
        onState(listener){fixture.stateChanged=listener;},onCapture(){},captureEvent(){},
        onRoomStatus(listener){window.__desktopTest.roomStatus=listener;},
        async command(type,payload){
          if(type==='open-room'){
            window.__desktopTest.rooms.push({type,payload});
            state={...state,room:{roomId:payload.url.split('/').at(-1),title:'测试聊天直播间'}};
            fixture.stateChanged(state);
            return {ok:true,roomStatus:{url:payload.url,title:state.room.title,loggedIn:true,loading:false}};
          }
          if(type==='open-standard-room'){
            window.__desktopTest.rooms.push({type,payload});
            await new Promise(resolve=>{window.__desktopTest.finishStandardRoom=resolve;});
            return {ok:true,roomStatus:{url:'https://live.bilibili.com/123',standardRoomId:null}};
          }
          if(type==='ai-get-state')return {ok:true,ai};
          if(type==='save-settings'){
            settings=payload.settings;
            fixture.saved=settings;
          }
          if(type==='start'||type==='stop'){
            fixture.actions.push({type,mode:payload?.mode});
            state={...state,status:type==='start'?'listening':'idle',mode:type==='start'?payload.mode:state.mode};
            fixture.stateChanged(state);
            return {ok:true,state};
          }
          if(type==='ai-set-mode'){
            window.__desktopTest.switches++;
            // Hold IPC open long enough to exercise the real UI's synchronous
            // re-render of the old radio, rather than relying on a timing race.
            await new Promise(resolve=>setTimeout(resolve,350));
            if(reject)return {ok:false,error:'模拟保存失败'};
            if(!inconsistent)ai={mode:payload.mode};
            return {ok:true,ai:{mode:payload.mode}};
          }
          return {ok:true,state,settings};
        },
      };
    },{reject,inconsistent,connected});
    await page.goto('https://desktop.test/desktop/ui/index.html');
    await page.waitForFunction(()=>document.body.dataset.ready==='true'&&document.body.dataset.aiReady==='true');
    if(openProSettings){
      await page.locator('input[name="interface-mode"][value="pro"]').check();
      await page.locator('#open-settings').click();
    }
    return {browser,page};
  }catch(error){await browser.close();throw error;}
}

test('desktop mode switch waits for asynchronous committed radio state', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop();
  try{
    await selectCommittedAIMode(page,'api');
    assert.equal(await page.locator('input[name="ai-mode"][value="api"]').isChecked(),true);
    assert.equal(await page.evaluate(()=>window.__desktopTest.switches),1);
    assert.equal(await page.locator('#chat-base-url').isVisible(),true);
  }finally{await browser.close();}
});

test('a late home or previous room status cannot replace a typed room after blur', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop();
  try{
    const input=page.locator('#room-url');
    await input.fill('34');
    await page.locator('#open-room-button').focus();
    await page.evaluate(()=>{
      window.__desktopTest.roomStatus({url:'https://www.bilibili.com/'});
      window.__desktopTest.roomStatus({url:'https://live.bilibili.com/999'});
    });
    assert.equal(await input.inputValue(),'34');
    await page.locator('#open-room-button').click();
    await page.waitForFunction(()=>window.__desktopTest.rooms.length===1);
    assert.equal(await page.evaluate(()=>window.__desktopTest.rooms[0].payload.url),'https://live.bilibili.com/34');
    await page.waitForFunction(()=>!document.querySelector('#room-url').disabled);
    await page.evaluate(()=>window.__desktopTest.roomStatus({url:'https://live.bilibili.com/123'}));
    assert.equal(await input.inputValue(),'https://live.bilibili.com/123');
  }finally{await browser.close();}
});

test('a public blanc URL opens directly and the standard-room action follows the current room status', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop();
  try{
    const standard=page.locator('#standard-room-button');
    assert.equal(await standard.isVisible(),false);
    await page.locator('#room-url').fill('https://live.bilibili.com/blanc/123/?share_source=copy');
    await page.locator('#room-url').press('Enter');
    await page.waitForFunction(()=>window.__desktopTest.rooms.length===1);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.rooms[0]),{
      type:'open-room',payload:{url:'https://live.bilibili.com/blanc/123'},
    });
    // An extracted id belongs only to the page on which it was observed.
    await page.evaluate(()=>window.__desktopTest.roomStatus({standardRoomId:'789'}));
    assert.equal(await standard.textContent(),'打开标准直播页 · 789');
    await page.evaluate(()=>window.__desktopTest.roomStatus({url:'https://live.bilibili.com/456'}));
    assert.equal(await standard.isVisible(),false);
    await page.evaluate(()=>window.__desktopTest.roomStatus({standardRoomId:'123evil'}));
    assert.equal(await standard.isVisible(),false);
    await page.evaluate(()=>{
      window.__desktopTest.roomStatus({standardRoomId:'789',loading:true});
      window.__desktopTest.roomStatus({loading:false});
    });
    assert.equal(await standard.isVisible(),false);
    await page.evaluate(()=>window.__desktopTest.roomStatus({standardRoomId:'123',loading:false}));
    await standard.click();
    assert.equal(await standard.isDisabled(),true);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.rooms[1]),{
      type:'open-standard-room',payload:{roomId:'123'},
    });
    await page.evaluate(()=>window.__desktopTest.finishStandardRoom());
    await standard.waitFor({state:'hidden'});
  }finally{await browser.close();}
});

test('desktop mode switch fails when persistence rejects the change', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop({reject:true});
  try{
    await assert.rejects(selectCommittedAIMode(page,'api',{timeout:1000}),/Timeout/);
    assert.equal(await page.locator('#ai-feedback').textContent(),'模拟保存失败');
    assert.equal(await page.evaluate(()=>window.__desktopTest.switches),1,'never retry rejected state changes');
  }finally{await browser.close();}
});

test('desktop mode switch verifies stored mode independently of rendered success', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop({inconsistent:true});
  try{
    await assert.rejects(selectCommittedAIMode(page,'api'),/AI mode was not committed/);
  }finally{await browser.close();}
});

async function openTestRoom(page){
  await page.getByLabel('B 站直播间链接或房间号').fill('12345');
  await page.locator('#open-room-button').click();
  await page.waitForFunction(()=>document.querySelector('#room-detail').textContent.includes('12345'));
}

test('ordinary home offers automatic start and stop without per-message controls', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop({openProSettings:false,connected:true});
  try{
    assert.equal(await page.locator('body').getAttribute('data-interface-mode'),'basic');
    for(const id of ['mode-picker','candidate-card','context-stream','open-settings']){
      assert.equal(await page.locator('#'+id).isVisible(),false,id);
    }
    await page.locator('#basic-action').click();
    assert.equal(await page.locator('#room-url').evaluate(input=>input===document.activeElement),true);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions),[]);
    await openTestRoom(page);
    await page.locator('#room-url').fill('789');
    assert.match(await page.locator('#basic-action').innerText(),/打开直播间/);
    await page.locator('#room-url').press('Escape');
    assert.match(await page.locator('#room-url').inputValue(),/12345/);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions),[]);
    await page.locator('input[name="interface-mode"][value="pro"]').check();
    await page.locator('input[name="mode"][value="auto"]').check();
    await page.locator('input[name="mode"][value="review"]').check();
    await page.locator('input[name="interface-mode"][value="basic"]').check();
    await page.locator('#basic-action').click();
    await page.waitForFunction(()=>document.querySelector('#status-label').textContent==='陪聊中');
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions),[{type:'start',mode:'auto'}]);
    await page.evaluate(async()=>{
      const {state}=await window.desktopAPI.command('get-state');
      window.__desktopTest.stateChanged({...state,waitingForVoice:true,activity:'请检查播放和音量，听到新语音后继续。'});
    });
    await page.waitForFunction(()=>document.querySelector('#basic-title').textContent==='等待主播说话');
    assert.match(await page.locator('#basic-status').innerText(),/检查播放和音量/);
    assert.match(await page.locator('#basic-action').innerText(),/停止|结束/);
    await page.locator('#basic-action').click();
    await page.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions.map(item=>item.type)),['start','stop']);
    await page.locator('input[name="interface-mode"][value="pro"]').check();
    assert.equal(await page.locator('input[name="mode"][value="review"]').isChecked(),true);
  }finally{await browser.close();}
});

test('ordinary mode directs an unconfigured user to AI connection and keeps tuning out of setup', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop({openProSettings:false});
  try{
    await openTestRoom(page);
    await page.locator('#basic-action').click();
    await page.locator('#settings-view').waitFor({state:'visible'});
    assert.equal(await page.locator('#chatgpt-sign-in').isVisible(),true);
    assert.equal(await page.locator('#room-notes').isVisible(),false);
    assert.equal(await page.locator('#min-interval').isVisible(),false);
    await selectCommittedAIMode(page,'api');
    assert.equal(await page.locator('#chat-api-key').isVisible(),true);
    assert.equal(await page.locator('#save-settings').isVisible(),true);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions),[]);
  }finally{await browser.close();}
});

test('professional controls persist across restart and a layout change never converts a review session to auto', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop({openProSettings:false,connected:true});
  try{
    const pro=page.locator('input[name="interface-mode"][value="pro"]');
    const basic=page.locator('input[name="interface-mode"][value="basic"]');
    await pro.check();
    await page.reload();
    await page.waitForFunction(()=>document.body.dataset.ready==='true' && document.body.dataset.aiReady==='true');
    assert.equal(await pro.isChecked(),true);
    assert.equal(await page.locator('#mode-picker').isVisible(),true);
    await page.locator('#open-settings').click();
    assert.equal(await page.locator('#min-interval').isVisible(),true);
    assert.equal(await page.locator('#room-notes').isVisible(),true);
    await page.locator('#close-settings').click();
    await openTestRoom(page);
    await page.locator('input[name="mode"][value="review"]').check();
    await page.locator('#start-button').click();
    await page.waitForFunction(()=>document.querySelector('#status-label').textContent==='陪聊中');
    await basic.check();
    assert.match(await page.locator('#basic-status').innerText(),/确认/);
    await pro.check();
    assert.equal(await page.locator('input[name="mode"][value="review"]').isChecked(),true);
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions),[{type:'start',mode:'review'}]);
    await basic.check();
    await page.locator('#basic-action').click();
    await page.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
    assert.deepEqual(await page.evaluate(()=>window.__desktopTest.actions.map(item=>item.type)),['start','stop']);
  }finally{await browser.close();}
});

test('saving AI setup from ordinary mode preserves saved professional tuning even after invalid unsaved edits', {skip:!playwright},async()=>{
  const {browser,page}=await openDesktop();
  try{
    await page.locator('#room-notes').fill('主播喜欢甜食');
    await page.locator('#avoid-topics').fill('公司名称\n私人地址');
    await page.locator('#min-interval').fill('75');
    await page.locator('#send-limit').fill('7');
    await page.locator('#session-minutes').fill('45');
    await page.locator('#save-settings').click();
    await page.waitForFunction(()=>window.__desktopTest.saved?.minIntervalSec===75);
    await page.locator('#room-notes').fill('未保存的草稿');
    await page.locator('#min-interval').fill('0');
    await page.locator('#send-limit').fill('0');
    await page.locator('input[name="interface-mode"][value="basic"]').check();
    await selectCommittedAIMode(page,'api');
    await page.locator('#chat-api-key').fill('test-only');
    await page.locator('#save-settings').click();
    await page.waitForFunction(()=>window.__desktopTest.saved?.chat?.apiKey==='test-only');
    const saved=await page.evaluate(()=>window.__desktopTest.saved);
    assert.equal(saved.roomNotes,'主播喜欢甜食');
    assert.equal(saved.avoidTopics,'公司名称\n私人地址');
    assert.equal(saved.minIntervalSec,75);
    assert.equal(saved.sendLimit,7);
    assert.equal(saved.sessionMinutes,45);
  }finally{await browser.close();}
});
