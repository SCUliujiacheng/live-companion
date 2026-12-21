import test from 'node:test';
import assert from 'node:assert/strict';

test('pause/cancel/stop while room validation awaits cannot forward an old send',async()=>{
  for(const action of ['pause','cancel','stop','singing']){
    let handler,resolveTab;const forwarded=[];
    const stored={activeSession:{id:'session',tabId:7,roomId:'123'},room:{tabId:7,roomId:'123'},state:{status:'listening',singing:false,pending:{text:'old'}}};
    const area={setAccessLevel:async()=>{},get:async()=>stored,set:async values=>Object.assign(stored,values),remove:async keys=>{for(const k of Array.isArray(keys)?keys:[keys])delete stored[k];}};
    const event={addListener(){}};
    globalThis.chrome={
      runtime:{id:'unit',getURL:path=>`chrome-extension://unit/${path}`,onMessage:{addListener:fn=>{handler=fn;}},getContexts:async()=>[{contextType:'OFFSCREEN_DOCUMENT'}],sendMessage:async()=>({ok:true})},
      storage:{local:area,session:area},action:{onClicked:event},sidePanel:{open:async()=>{}},
      tabs:{onRemoved:event,onUpdated:event,get:()=>new Promise(r=>{resolveTab=r;}),sendMessage:async(id,msg)=>{forwarded.push(msg);return {ok:true};}},
      offscreen:{closeDocument:async()=>{}}
    };
    await import(`../extension/background.js?case=${action}`);
    const invoke=(type,sender,extra={})=>new Promise(resolve=>handler({target:'background',type,...extra},{id:'unit',url:`chrome-extension://unit/${sender}`},resolve));
    const sending=invoke('send','offscreen.html',{sessionId:'session',text:'old',messageId:'m1'});
    while(!resolveTab)await new Promise(r=>setImmediate(r));
    const cancelled=await invoke(action,'sidepanel.html',{value:true});assert.equal(cancelled.ok,true);
    resolveTab({id:7,url:'https://live.bilibili.com/123',title:'room'});
    assert.equal((await sending).ok,false,action);
    assert.equal(forwarded.filter(m=>m.type==='send').length,0,action);
  }
  delete globalThis.chrome;
});

test('stop notifies the page before waiting for storage or audio shutdown',async()=>{
  let handler,releaseRemoval;const sent=[];
  const stored={activeSession:{id:'s',tabId:7,roomId:'123'},state:{status:'listening'}};
  const event={addListener(){}};
  const area={setAccessLevel:async()=>{},get:async()=>stored,set:async()=>{},remove:()=>new Promise(r=>{releaseRemoval=r;})};
  globalThis.chrome={runtime:{id:'unit',getURL:p=>`chrome-extension://unit/${p}`,onMessage:{addListener:f=>{handler=f;}},getContexts:async()=>[],sendMessage:async()=>({ok:true})},storage:{local:area,session:area},action:{onClicked:event},tabs:{onRemoved:event,onUpdated:event,sendMessage:async(id,m)=>{sent.push(m);return {ok:true};}}};
  await import('../extension/background.js?case=stop-order');
  const stopped=new Promise(resolve=>handler({target:'background',type:'stop'},{id:'unit',url:'chrome-extension://unit/sidepanel.html'},resolve));
  while(!releaseRemoval)await new Promise(r=>setImmediate(r));
  assert.equal(sent[0]?.type,'detach');releaseRemoval();assert.equal((await stopped).ok,true);delete globalThis.chrome;
});

test('a panel state query during capture startup cannot erase the new session',async()=>{
  let handler,releaseContexts;let exists=false,contextCalls=0;
  const room={tabId:7,roomId:'123',title:'test'};
  const stored={room,state:{status:'idle',room},settings:{},secrets:{chatApiKey:'test-key',transcriptionApiKey:'test-key'}};
  const event={addListener(){}};
  const area={setAccessLevel:async()=>{},get:async()=>({...stored}),set:async value=>Object.assign(stored,value),remove:async key=>{delete stored[key];}};
  globalThis.chrome={
    runtime:{id:'unit',getURL:p=>`chrome-extension://unit/${p}`,onMessage:{addListener:f=>{handler=f;}},sendMessage:async()=>({ok:true}),getContexts:async()=>{if(++contextCalls===1)return new Promise(r=>{releaseContexts=r;});return exists?[{}]:[];}},
    storage:{local:area,session:area},action:{onClicked:event},permissions:{contains:async()=>true},scripting:{executeScript:async()=>{}},
    tabs:{onRemoved:event,onUpdated:event,get:async()=>({id:7,url:'https://live.bilibili.com/123'}),sendMessage:async()=>({ok:true})},
    offscreen:{createDocument:async()=>{exists=true;},closeDocument:async()=>{exists=false;}},tabCapture:{getMediaStreamId:async()=>'test-stream'}
  };
  await import('../extension/background.js?case=start-query');
  const invoke=(type,url='sidepanel.html',extra={})=>new Promise(resolve=>handler({target:'background',type,...extra},{id:'unit',url:`chrome-extension://unit/${url}`},resolve));
  const starting=invoke('start');while(!releaseContexts)await new Promise(r=>setImmediate(r));
  const id=stored.activeSession.id;
  assert.equal((await invoke('get-state')).state.status,'starting');
  releaseContexts([]);assert.equal((await starting).ok,true);
  assert.equal((await invoke('state','offscreen.html',{sessionId:id,state:{status:'listening',room}})).ok,true);
  assert.equal((await invoke('get-state')).state.status,'listening');delete globalThis.chrome;
});

test('cancel blocks a send initiated while cancellation acknowledgement is pending',async()=>{
  let handler,releasePublish;const sent=[];
  const stored={activeSession:{id:'s',tabId:7,roomId:'123'},state:{status:'listening',singing:false,pending:{text:'old'}}};
  const event={addListener(){}};
  const area={setAccessLevel:async()=>{},get:async()=>stored,set:values=>new Promise(r=>{Object.assign(stored,values);releasePublish=r;}),remove:async()=>{}};
  globalThis.chrome={runtime:{id:'unit',getURL:p=>`chrome-extension://unit/${p}`,onMessage:{addListener:f=>{handler=f;}},getContexts:async()=>[{}],sendMessage:async()=>({ok:true})},storage:{local:area,session:area},action:{onClicked:event},tabs:{onRemoved:event,onUpdated:event,get:async()=>({id:7,url:'https://live.bilibili.com/123'}),sendMessage:async(id,m)=>{sent.push(m);return {ok:true};}}};
  await import('../extension/background.js?case=cancel-barrier');
  const invoke=(type,url,extra={})=>new Promise(resolve=>handler({target:'background',type,...extra},{id:'unit',url:`chrome-extension://unit/${url}`},resolve));
  const cancel=invoke('cancel','sidepanel.html');while(!releasePublish)await new Promise(r=>setImmediate(r));
  assert.equal((await invoke('send','offscreen.html',{sessionId:'s',text:'late',messageId:'m'})).ok,false);
  assert.equal(sent.filter(m=>m.type==='send').length,0);
  releasePublish();assert.equal((await cancel).ok,true);delete globalThis.chrome;
});

test('worker keeps review IDs, expiry and self messages intact across extension contexts', async t=>{
  let handler;
  const offscreen=[],room=[];
  const stored={activeSession:{id:'session',tabId:7,roomId:'123'},state:{status:'listening',singing:false}};
  const area={setAccessLevel:async()=>{},get:async()=>stored};
  const event={addListener(){}};
  globalThis.chrome={
    runtime:{id:'unit',getURL:p=>'chrome-extension://unit/'+p,onMessage:{addListener:fn=>{handler=fn;}},
      getContexts:async()=>[{}],sendMessage:async msg=>{offscreen.push(msg);return {ok:true};}},
    storage:{local:area,session:area},action:{onClicked:event},
    tabs:{onRemoved:event,onUpdated:event,get:async()=>({id:7,url:'https://live.bilibili.com/123'}),
      sendMessage:async(_id,msg)=>{room.push(msg);return {ok:true};}}
  };
  t.after(()=>{delete globalThis.chrome;});
  await import('../extension/background.js?case=review-forward');
  const invoke=(message,sender)=>new Promise(resolve=>handler({target:'background',...message},{id:'unit',...sender},resolve));
  await invoke({type:'send-now',candidateId:'reviewed'},{url:'chrome-extension://unit/sidepanel.html'});
  assert.equal(offscreen[0].candidateId,'reviewed');
  const expiresAt=Date.now()+10_000;
  await invoke({type:'send',sessionId:'session',messageId:'reviewed',expiresAt,text:'这一句'},{url:'chrome-extension://unit/offscreen.html'});
  assert.equal(room[0].expiresAt,expiresAt);
  assert.equal(room[0].messageId,'reviewed');
  await invoke({type:'room-events',sessionId:'session',events:[{text:'上一句',kind:'self'},{text:'下一句',kind:'speech'}]},
    {tab:{id:7},url:'https://live.bilibili.com/123'});
  assert.deepEqual(offscreen.at(-1).events.map(e=>e.kind),['self','chat']);
});

async function extensionFixture(t){
  let handler,exists=true;
  const room={tabId:7,roomId:'123',title:'local'};
  const local={settings:{sendLimit:3}};
  const session={activeSession:{id:'session',...room},room,state:{status:'listening',mode:'auto',room},
    secrets:{chatApiKey:'mock-chat',transcriptionApiKey:'mock-audio'}};
  const requests=[],event={addListener(){}};
  const area=source=>({setAccessLevel:async()=>{},get:async()=>structuredClone(source),
    set:async values=>Object.assign(source,structuredClone(values)),remove:async key=>{delete source[key];}});
  globalThis.chrome={
    runtime:{id:'unit',getURL:path=>'chrome-extension://unit/'+path,onMessage:{addListener:fn=>{handler=fn;}},
      getContexts:async()=>exists?[{}]:[],sendMessage:async message=>{requests.push(message);return {ok:true};}},
    storage:{local:area(local),session:area(session)},action:{onClicked:event},
    tabs:{onRemoved:event,onUpdated:event,get:async()=>({id:7,url:'https://live.bilibili.com/123'}),
      sendMessage:async(_tab,message)=>{requests.push(message);return {ok:true};}},
    offscreen:{createDocument:async()=>{exists=true;},closeDocument:async()=>{exists=false;}},
    tabCapture:{getMediaStreamId:async()=>'mock-tab'},scripting:{executeScript:async()=>{}},permissions:{contains:async()=>true}
  };
  await import('../extension/background.js?case='+crypto.randomUUID());
  t.after(()=>{delete globalThis.chrome;});
  const invoke=(type,extra={},from='sidepanel.html')=>new Promise(resolve=>handler({target:'background',type,...extra},
    {id:'unit',url:'chrome-extension://unit/'+from},resolve));
  const loss=sendAttempts=>invoke('state',{sessionId:'session',state:{status:'paused',recoveryId:'lost',
      room,mode:'auto',sendAttempts,sentCount:1,sendLimit:3}},'offscreen.html');
  return {invoke,loss,session,requests,crash:()=>{exists=false;}};
}

test('extension disarms page immediately and exchanges a single disconnect for a new review stream',async t=>{
  const h=await extensionFixture(t);
  await h.loss(2);
  assert.equal(h.requests[0].type,'cancel-send');
  assert.equal((await h.invoke('reconnect',{recoveryId:'old'})).ok,false);
  const results=await Promise.all([1,2].map(()=>h.invoke('reconnect',{recoveryId:'lost'})));
  assert.equal(results.filter(r=>r.ok).length,1);
  const starts=h.requests.filter(m=>m.type==='start');
  assert.equal(starts.length,1);
  assert.equal(starts[0].mode,'review');assert.notEqual(starts[0].sessionId,'session');
  assert.deepEqual(starts[0].budget,{sendAttempts:2,sentCount:1});
  assert.equal((await h.loss(2)).ok,false);
});

test('timer expiry only detaches the matching active extension session',async t=>{
  const h=await extensionFixture(t);
  assert.equal((await h.invoke('deadline',{sessionId:'old'},'offscreen.html')).ok,false);
  assert.equal(h.requests.length,0);
  assert.equal((await h.invoke('deadline',{sessionId:'session'},'offscreen.html')).ok,true);
  const {state}=await h.invoke('get-state');
  assert.equal(state.status,'idle');assert.equal(state.timedOut,true);
  assert.ok(h.requests.some(m=>m.type==='detach'));
});

test('a missing offscreen page cannot leave a live badge, stale candidate or active page hook',async t=>{
  const h=await extensionFixture(t);
  await h.loss(3);
  assert.equal((await h.invoke('reconnect',{recoveryId:'lost'})).ok,false);
  h.crash();
  const result=await h.invoke('check-session');
  assert.equal(result.state.status,'idle');
  assert.equal(result.state.recoveryId,null);
  assert.equal(result.state.pending,null);
  assert.equal(h.session.activeSession,undefined);
  assert.equal(result.settings,undefined);
  assert.ok(h.requests.some(m=>m.type==='detach'));
  assert.ok(!h.requests.some(m=>m.type==='start'));
});

test('interrupted extension save cannot reuse the previous provider keys with a new address',async t=>{
  const h=await extensionFixture(t);h.crash();
  assert.equal((await h.invoke('get-state')).settings.chat.apiKey,'mock-chat');
  const write=chrome.storage.session.set;
  chrome.storage.session.set=async value=>{if(value.secrets)throw new Error('simulated interruption');return write(value);};
  const settings={chat:{baseUrl:'https://chat-new.test/v1',apiKey:'mock-2'},transcription:{baseUrl:'https://audio-new.test/v1',apiKey:'mock-3'}};
  assert.equal((await h.invoke('save-settings',{settings})).ok,false);
  const result=await h.invoke('get-state');
  assert.equal(result.settings.chat.baseUrl,settings.chat.baseUrl);
  assert.equal(result.settings.chat.apiKey,'');
  assert.equal(result.settings.transcription.apiKey,'');
});
