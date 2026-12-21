// Real desktop app, real IPC/audio, local fake website and fake AI provider.
// No real account, microphone, provider key or public message is involved.
import {_electron} from 'playwright';
import {waitForPendingCandidate,selectCommittedAIMode} from './desktop-smoke-helpers.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
const root=resolve(import.meta.dirname,'..');
const profile=await mkdtemp(join(tmpdir(),'live-companion-app-smoke-'));
const requests=[];
const speechText='今天聊聊喜欢的电影，你们最近有看什么电影吗？';
const viewerText='有没有推荐的电影呀';
let receivedJointContext=false;
const server=createServer(async(req,res)=>{
  const buffers=[];for await(const chunk of req)buffers.push(chunk);
  const body=Buffer.concat(buffers);requests.push({at:Date.now(),path:req.url,bytes:body.length});
  res.setHeader('Content-Type','application/json');
  if(req.url.endsWith('/audio/transcriptions'))res.end(JSON.stringify({text:speechText}));
  else if(req.url.endsWith('/models'))res.end(JSON.stringify({data:[{id:'test-transcription'}]}));
  else if(req.url.endsWith('/chat/completions')){
    const request=JSON.parse(body);
    assert.doesNotMatch(body.toString('utf8'),/本机跳过|屏蔽测试|禁止外传|测试屏蔽词/);
    const userMessage=request.messages.find(message=>message.role==='user');
    const isTest=request.messages.length===1&&userMessage?.content==='Reply only OK.';
    let source;
    if(!isTest){
      const {events,currentSources}=JSON.parse(userMessage.content);
      source=currentSources.at(-1);
      receivedJointContext ||= events.some(event=>event.kind==='speech'&&event.text===speechText) &&
        events.some(event=>event.kind==='chat'&&event.user==='观众A'&&event.text===viewerText);
    }
    res.end(JSON.stringify({choices:[{message:{content:isTest?'OK':JSON.stringify({action:'reply',source,text:'最近想找部轻松的电影看',reason:'接电影话题',confidence:.96,scene:'chat',respondsToSelf:false})}}]}));
  }else{res.statusCode=404;res.end('{}');}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}/v1`;
const env={...process.env,LIVE_COMPANION_TEST_USER_DATA:profile};delete env.ELECTRON_RUN_AS_NODE;
let application,ui,roomEval;
let stage='launch';
const stderr=[],errors=[];
const output=join(root,'output/playwright');
await mkdir(output,{recursive:true});
async function captureScreenshot(name){
  const screenshot=await application.evaluate(async({BrowserWindow})=>{
    const window=BrowserWindow.getAllWindows()[0];
    if(!window)return null;
    window.setOpacity(0);
    window.setSkipTaskbar(true);
    window.showInactive();
    const image=await window.webContents.capturePage(undefined,{stayAwake:true});
    return image.toPNG().toString('base64');
  });
  if(screenshot)await writeFile(join(output,name),Buffer.from(screenshot,'base64'));
}
try{
  application=await _electron.launch({args:[join(root,'tests/fixtures/desktop-integration/main.cjs')],env,timeout:40000});
  application.process().stderr.on('data',data=>stderr.push(data.toString()));
  ui=await application.firstWindow();
  await ui.waitForFunction(()=>document.body.dataset.ready==='true');
  await application.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.hide();});
  ui.on('pageerror',error=>errors.push(error.message));
  await ui.evaluate(()=>{
    window.__smokeStates=[];
    window.__standardRooms=[];
    window.AudioContext=class extends window.AudioContext {
      constructor(...args){super(...args);window.__smokeAudioContext=this;}
    };
    const getUserMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async options=>{
      const capture=await getUserMedia(options);
      window.__smokeTrack=capture.getAudioTracks()[0];
      return capture;
    };
    window.desktopAPI.onRoomStatus(status=>{
      if(status.standardRoomId)window.__standardRooms.push(String(status.standardRoomId));
    });
    let previous='';
    window.desktopAPI.onState(state=>{
      const summary={status:state.status,mode:state.mode,pending:state.pending,sentCount:state.sentCount,activity:state.activity,error:state.error,logs:state.logs};
      const key=JSON.stringify(summary);
      if(key!==previous){window.__smokeStates.push({at:Date.now(),...summary});previous=key;}
      if(window.__smokeStates.length>100)window.__smokeStates.shift();
    });
  });
  stage='open-event-and-standard-room';
  await ui.locator('#room-url').fill('34');await ui.locator('#open-room-button').click();
  await ui.waitForFunction(()=>window.__standardRooms.includes('12345'));
  const before=await application.evaluate(({webContents})=>{
    const view=webContents.getAllWebContents().find(wc=>wc.getURL()==='https://live.bilibili.com/34');
    return view?.mainFrame.frames.map(frame=>frame.url);
  });
  assert.ok(before?.includes('https://live.bilibili.com/blanc/12345'),'the event page embeds the expected same-origin standard frame');
  await ui.locator('#standard-room-button').click();
  await ui.waitForFunction(()=>document.querySelector('#room-detail').textContent.includes('12345'));
  const roomId=await application.evaluate(({webContents})=>webContents.getAllWebContents().find(page=>page.getURL()==='https://live.bilibili.com/blanc/12345')?.id);
  assert.ok(roomId,'the standard page is now the top-level room');
  roomEval=source=>application.evaluate(({webContents},{id,source})=>webContents.fromId(id).executeJavaScript(source,true),{id:roomId,source});
  assert.equal(await roomEval('typeof window.desktopAPI'),'undefined','remote room cannot access privileged API');
  assert.equal(await roomEval('typeof window.require'),'undefined','remote room has no Node require');
  assert.equal(await roomEval('Boolean(document.querySelector("#play"))'),true,JSON.stringify({document:await roomEval('({url:location.href,title:document.title,text:document.body.innerText.slice(0,400)})'),fixture:await application.evaluate(()=>globalThis.__desktopFixtureDiagnostics)}));
  stage='configure-providers';
  await ui.locator('input[name="interface-mode"][value="pro"]').check();
  await ui.locator('#open-settings').click();
  await ui.waitForFunction(()=>document.body.dataset.aiReady==='true');
  await selectCommittedAIMode(ui,'api');
  for(const kind of ['chat','transcription']){await ui.locator(`#${kind}-base-url`).fill(base);await ui.locator(`#${kind}-api-key`).fill('test-only-fake-key');await ui.locator(`#${kind}-model`).fill(`test-${kind}`);}
  await ui.locator('#nickname').fill('测试观众');
  await ui.locator('#avoid-topics').fill('本机跳过\n测试屏蔽词');
  if(process.env.LIVE_TEST_TIMER==='1')await ui.locator('#session-minutes').fill('1');
  await ui.locator('#save-settings').click();await ui.waitForFunction(()=>document.querySelector('#feedback').textContent.includes('设置已保存'));
  await ui.locator('#test-chat').click();await ui.waitForFunction(()=>document.querySelector('#chat-test-result').textContent.includes('连接测试通过'));
  await ui.locator('#test-transcription').click();await ui.waitForFunction(()=>document.querySelector('#transcription-test-result').textContent.includes('未测试实际音频转写'));
  await ui.locator('#close-settings').click();
  stage='manual-send';
  await roomEval('document.querySelector("#play").click(); true');
  await ui.locator('#start-button').click();
  await ui.waitForFunction(()=>['陪聊中','需要处理'].includes(document.querySelector('#status-label').textContent));
  assert.equal(await ui.locator('#status-label').textContent(),'陪聊中',await ui.locator('#feedback').textContent());
  await roomEval(`addChat("屏蔽测试","本机 跳过，禁止外传");addChat("观众A",${JSON.stringify(viewerText)}); true`);
  await waitForPendingCandidate(ui,{mode:'review'});
  assert.ok(requests.some(request=>request.path.endsWith('/audio/transcriptions')&&request.bytes>1000),'real captured WAV reached fake transcription endpoint');
  assert.ok(receivedJointContext,'a single generation request included the streamer transcript and the new viewer message');
  assert.equal(await roomEval('sent.length'),0,'review mode never posts by timer');
  await ui.locator('#send-now-button').click();
  await ui.waitForFunction(()=>document.querySelector('#sent-count').textContent.includes('1 条'));
  assert.deepEqual(await roomEval('sent'),['最近想找部轻松的电影看']);
  await ui.locator('#pause-button').click();await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='已暂停');
  if(process.env.LIVE_TEST_TIMER==='1'){
    const sent=await roomEval('sent.length');
    await ui.waitForFunction(()=>document.querySelector('#sent-count').textContent.includes('已定时结束'),undefined,{timeout:72000});
    await ui.waitForFunction(()=>window.__smokeTrack.readyState==='ended');
    assert.equal(await roomEval('sent.length'),sent);
    console.log('PASS timed stop from pause released the audio track without an extra send');
  }else{
    await ui.locator('#stop-button').click();await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  }
  // Exercise the automatic path with real countdown timing and the same native
  // audio/HTTP/page adapter pipeline. This still only posts into the fixture.
  stage='automatic-send';
  await ui.locator('input[name="mode"][value="auto"]').check();
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  assert.equal(await roomEval('sent.length'),1,'fresh automatic candidate has not sent before countdown');
  await ui.waitForFunction(()=>document.querySelector('#sent-count').textContent.includes('1 条'),undefined,{timeout:12000});
  assert.equal(await roomEval('sent.length'),2,'automatic countdown posted exactly one additional message');
  await ui.locator('#stop-button').click();await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  stage='lock-screen-during-countdown';
  const power=type=>application.evaluate(({powerMonitor},event)=>powerMonitor.emit(event),type);
  const stopped=async()=>{
    await ui.waitForFunction(()=>window.__smokeTrack.readyState==='ended' &&
      document.querySelector('#status-label').textContent==='未开始' && !document.querySelector('#power-notice').hidden);
    assert.equal(await ui.locator('#candidate-text').textContent(),'');
    assert.equal(await roomEval('sent.length'),2);
  };
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  await power('lock-screen');await stopped();
  await power('suspend');await power('resume');
  assert.equal((await ui.evaluate(()=>window.desktopAPI.command('start',{mode:'auto'}))).ok,false);
  await power('unlock-screen');
  await ui.waitForFunction(()=>document.querySelector('#power-notice').textContent.includes('系统锁屏已结束'));
  await ui.locator('#desktop-sidebar').evaluate(node=>{node.scrollTop=0;});
  await captureScreenshot('desktop-interrupted.png');
  await ui.locator('input[name="interface-mode"][value="basic"]').check();
  await ui.locator('#basic-action-label').filter({hasText:'进入专业模式核对'}).waitFor();
  await captureScreenshot('desktop-interrupted-basic.png');
  await ui.locator('#basic-action').click();
  assert.equal(await ui.locator('input[name="mode"][value="auto"]').isDisabled(),true);
  assert.equal(await ui.locator('input[name="mode"][value="review"]').isChecked(),true);
  await new Promise(resolve=>setTimeout(resolve,5800));await stopped();
  stage='suspend-after-filling-before-click';
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'review'});
  await captureScreenshot('desktop-review-restart.png');
  await roomEval(`document.querySelector('.chat-input').addEventListener('input',()=>{
    document.querySelector('.send-btn-wrapper').setAttribute('aria-disabled','true');
  },{once:true});true`);
  await ui.locator('#send-now-button').click();
  assert(await roomEval(`Boolean(document.querySelector('.chat-input').value)`));
  await power('suspend');await stopped();
  await power('resume');
  await ui.waitForFunction(()=>document.querySelector('#power-notice').textContent.includes('电脑休眠已结束'));
  await roomEval(`document.querySelector('.send-btn-wrapper').removeAttribute('aria-disabled');true`);
  await new Promise(resolve=>setTimeout(resolve,1000));await stopped();
  assert.equal(await roomEval(`document.querySelector('.chat-input').value`),'');
  await ui.locator('#start-button').click();await waitForPendingCandidate(ui,{mode:'review'});
  assert.equal(await roomEval('sent.length'),2);
  await ui.locator('#stop-button').click();await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  await ui.locator('input[name="mode"][value="auto"]').check();
  stage='disconnect-and-reconnect';
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  await ui.evaluate(()=>window.__smokeTrack.dispatchEvent(new Event('ended')));
  await ui.waitForFunction(()=>document.querySelector('#pause-button').textContent==='重新连接');
  assert.equal(await ui.evaluate(()=>window.__smokeTrack.readyState),'ended');
  assert.equal(await ui.locator('#candidate-text').textContent(),'');
  await ui.locator('#pause-button').click();
  await waitForPendingCandidate(ui,{mode:'review'});
  assert.equal(await ui.evaluate(()=>window.__smokeTrack.readyState),'live');
  await new Promise(resolve=>setTimeout(resolve,6500));
  assert.equal(await roomEval('sent.length'),2,'neither the old candidate nor the new review candidate can auto-send');
  await ui.locator('#stop-button').click();
  await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  await ui.locator('input[name="mode"][value="auto"]').check();
  stage='suspend-audio-during-countdown';
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  assert.equal(await ui.evaluate(()=>window.__smokeTrack.readyState),'live');
  await ui.evaluate(()=>window.__smokeAudioContext.suspend());
  await ui.waitForFunction(()=>document.querySelector('#pause-button').textContent==='重新连接');
  assert.equal(await ui.evaluate(()=>window.__smokeTrack.readyState),'ended');
  assert.equal(await ui.locator('#candidate-text').textContent(),'');
  assert.equal(await roomEval('sent.length'),2,'a suspended audio graph must cancel the automatic countdown');
  await ui.locator('#stop-button').click();
  await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  await ui.locator('input[name="mode"][value="auto"]').check();
  stage='pause-pending-automatic';
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  assert.equal(await roomEval('sent.length'),2,'fresh pending candidate exists before pausing');
  await ui.locator('#pause-button').click();
  await new Promise(resolve=>setTimeout(resolve,6500));
  assert.equal(await roomEval('sent.length'),2,'pausing a pending automatic reply prevents late posts');
  await ui.locator('#stop-button').click();
  await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始');
  stage='change-room-pending-automatic';
  await ui.locator('#start-button').click();
  await waitForPendingCandidate(ui,{mode:'auto'});
  const countBefore=await roomEval('Number(sessionStorage.fixtureSendCount)');
  assert.equal(countBefore,2);
  await ui.locator('#room-url').fill('67890');await ui.locator('#open-room-button').click();
  await ui.waitForFunction(()=>document.querySelector('#status-label').textContent==='未开始' &&
    document.querySelector('#room-detail').textContent.includes('67890'));
  await new Promise(resolve=>setTimeout(resolve,6500));
  assert.equal(await roomEval('location.pathname'),'/67890');
  assert.deepEqual(await roomEval('sent'),[],'previous candidate was not sent to the new room');
  assert.equal(await roomEval('Number(sessionStorage.fixtureSendCount)'),countBefore,'room change cancelled the pending send');
  assert.deepEqual(errors,[]);
  await captureScreenshot('desktop-integration.png');
  const results={ok:true,checks:['desktop bootstrap','event iframe discovery and standard room navigation','remote isolation','API settings and provider switching','local chat and transcription tests','real tab audio to WAV to HTTP','one model request with streamer speech and new viewer danmaku','model candidate','manual send and echo','automatic countdown and single send','pause pending reply without late post','room change cancels pending reply in both rooms','stop'],requests};
  results.checks.push('audio loss cancels the old candidate and reconnects only on request in review mode');
  results.checks.push('suspending a live audio context cancels a pending auto countdown and requires reconnection');
  results.checks.push('simulated lock, suspend, resume and unlock abort auto countdown, end the track and require a manual review-mode restart');
  results.checks.push('simulated suspend after filling a draft cancels the pre-click operation and leaves no stale composer text');
  await writeFile(join(root,'output/playwright/desktop-integration.json'),JSON.stringify(results,null,2));
  console.log(JSON.stringify(results,null,2));
}catch(error){
  const diagnostics={ok:false,stage,error:{message:error.message,stack:error.stack},requests,errors,stderr};
  // Save each layer independently: a crashed renderer must not hide the HTTP
  // trace or original failure, and screenshots are useful even when IPC fails.
  const collect=async(name,read)=>{try{diagnostics[name]=await read();}catch(failure){diagnostics[name]={error:failure.message};}};
  if(ui){
    await collect('ui',()=>ui.evaluate(()=>({text:document.body.innerText,mode:document.querySelector('input[name="mode"]:checked')?.value,candidateHidden:document.querySelector('#candidate-content')?.hidden,aiMode:document.body.dataset.aiMode,aiModeChecked:document.querySelector('input[name="ai-mode"]:checked')?.value,aiModeDisabled:document.querySelector('#ai-mode-picker')?.disabled,states:window.__smokeStates})));
    await collect('ai',()=>ui.evaluate(()=>window.desktopAPI.command('ai-get-state')));
    await collect('state',()=>ui.evaluate(async()=>{const result=await window.desktopAPI.command('get-state');return {ok:result.ok,state:result.state,error:result.error};}));
  }
  if(roomEval)await collect('room',()=>roomEval('({sent:window.sent,text:document.body.innerText})'));
  if(application){
    await collect('fixture',()=>application.evaluate(()=>globalThis.__desktopFixtureDiagnostics));
    await collect('screenshot',async()=>{await captureScreenshot('desktop-integration-failure.png');return 'desktop-integration-failure.png';});
  }
  await writeFile(join(output,'desktop-integration.json'),JSON.stringify(diagnostics,null,2));
  console.error(JSON.stringify(diagnostics,null,2));
  throw error;
}finally{
  await application?.close();await new Promise(resolve=>server.close(resolve));
  assert.equal(dirname(resolve(profile)),resolve(tmpdir()));assert.ok(basename(profile).startsWith('live-companion-app-smoke-'));
  await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:300});
}
