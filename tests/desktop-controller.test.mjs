import test from 'node:test';
import assert from 'node:assert/strict';
import {DesktopController} from '../desktop/controller.js';
import {normalizeSettings} from '../extension/core/settings.js';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const candidate={action:'reply',text:'家务也开始批量处理啦',reason:'接住洗碗话题',scene:'chat',confidence:0.9,respondsToSelf:false};
function harness(overrides={}){
  let now=1_800_000_000_000;
  let saved=normalizeSettings({chat:{apiKey:'private-chat-key'},transcription:{apiKey:'private-audio-key'}});
  const calls=[],emitted=[];
  const controller=new DesktopController({
    loadSettings:async()=>saved,saveSettings:async value=>{saved=value;},clearSettings:async()=>{saved=normalizeSettings({});},
    roomCommand:async(type,payload)=>{calls.push({type,...payload});return {ok:true};},
    captureStart:async sessionId=>{calls.push({type:'capture-start',sessionId});return {ok:true};},
    captureStop:async()=>{calls.push({type:'capture-stop'});},
    emit:state=>emitted.push(state),generate:async()=>candidate,transcribe:async()=> '我都是攒两顿的碗一起洗',now:()=>now,...overrides,
  });
  return {controller,calls,emitted,advance:ms=>{now+=ms;},time:()=>now,getSaved:()=>saved};
}
async function started(t,overrides={},mode='review'){
  const h=harness(overrides);t.after(()=>h.controller.command('stop'));
  await h.controller.setRoom({roomId:'123',title:'测试直播间'});
  assert.equal((await h.controller.command('start',{mode})).ok,true);
  return h;
}
async function voice(h){await h.controller.onSegment(new Blob(['wav'],{type:'audio/wav'}),{at:h.time()});await flush();}

const timed={loadSettings:async()=>normalizeSettings({sessionMinutes:1}),validateProviders:async()=>{}};

test('lock and sleep independently block starts and invalidate auto candidates and stale UI requests',async t=>{
  const h=await started(t,{},'auto'),c=h.controller;
  await voice(h);assert(c.state.pending);
  const original=c.sessionId, candidateId=c.state.pending.id;
  const closed=c.powerEvent('lock-screen');
  assert.equal(c.sessionId,null);assert.equal(c.state.pending,null);
  assert(h.calls.some(item=>item.type==='cancel-send'&&item.sessionId===original));
  assert(h.calls.some(item=>item.type==='detach'&&item.sessionId===original));
  assert(h.calls.some(item=>item.type==='capture-stop'));
  await closed;await c.powerEvent('suspend');await c.powerEvent('resume');
  const start=epoch=>c.command('start',{mode:'auto',powerEpoch:epoch});
  assert.equal((await start(c.state.power.epoch)).ok,false);
  await c.powerEvent('unlock-screen');h.advance(12000);await c.tick();
  assert(!h.calls.some(item=>item.type==='send'));assert.equal(c.state.status,'idle');
  assert.equal((await start(0)).ok,false);
  assert.equal((await c.command('send-now',{candidateId})).ok,false);
  assert.equal((await c.command('resume')).ok,false);
  assert.equal((await start(c.state.power.epoch)).ok,true);
  assert.notEqual(c.sessionId,original);assert.equal(c.state.mode,'review');
  await voice(h);h.advance(9000);await c.tick();assert(!h.calls.some(item=>item.type==='send'));
  await c.command('stop');assert((await start(c.state.power.epoch)).ok);assert.equal(c.state.mode,'auto');
});

test('interruptions during provider validation, room attach or pending capture never start after wake',async t=>{
  for(const step of ['validation','attach','capture']){
    const wait=deferred();let stops=0;
    const h=harness({validateProviders:()=>step==='validation'?wait.promise:undefined,
      roomCommand:async type=>step==='attach'&&type==='attach'?wait.promise:{ok:true},
      captureStart:()=>wait.promise,captureStop:()=>{stops++;return {ok:true};}});
    const c=h.controller;t.after(()=>c.command('stop'));await c.setRoom({roomId:'123'});
    const opening=c.command('start',{mode:'auto'});await flush();assert(c.starting);
    const closing=c.powerEvent('suspend');const waking=c.powerEvent('resume');
    wait.resolve({ok:true});await Promise.all([closing,waking]);
    assert.equal((await opening).ok,false);assert.equal(c.sessionId,null);assert(!c.engine);
    assert.equal(c.state.status,'idle');assert(c.state.power.review);
    assert.equal(stops,step==='capture'?2:1);
  }
});

test('interruption while reconnect is closing does not create another capture',async t=>{
  const close=deferred(),h=await started(t,{captureStop:()=>close.promise}),c=h.controller;
  c.onCaptureEnded('断开',c.sessionId);
  const reconnect=c.command('reconnect',{recoveryId:c.state.recoveryId});
  const lock=c.powerEvent('lock-screen');close.resolve({ok:true});await lock;
  assert.equal((await reconnect).ok,false);await c.powerEvent('unlock-screen');
  assert.equal(h.calls.filter(item=>item.type==='capture-start').length,1);
  assert.equal(c.sessionId,null);assert(c.state.power.review);
});

test('a resume without a preceding suspend cancels transcription, queued segments and late generated replies',async t=>{
  for(const stage of ['speech','chat']){
    const wait=deferred();let signal,segments=0;
    const h=await started(t,{transcribe:async(_s,_b,options)=>{segments++;if(stage==='speech'){signal=options.signal;return wait.promise;}return '我都是攒两顿的碗一起洗';},
      generate:async(...args)=>{signal=args.find(x=>x?.signal)?.signal;return wait.promise;}},'auto');
    const c=h.controller;const audio=c.onSegment(new Blob(['wav']),{at:h.time()});await flush();
    if(stage==='speech')await c.onSegment(new Blob(['queued']),{at:h.time()});
    await c.powerEvent('resume');assert(signal?.aborted);wait.resolve(stage==='chat'?candidate:'迟到语音');
    await audio;await flush();assert.equal(segments,1);assert.equal(c.state.pending,null);
    assert(!h.calls.some(item=>item.type==='send'));assert.equal(c.sessionId,null);
  }
});

test('wall deadline disarms a pending send and closes capture even after a long pause',async t=>{
  const h=await started(t,timed);
  await voice(h);
  assert.ok(h.controller.state.pending);
  await h.controller.command('pause');
  h.advance(3_600_000);
  await h.controller.tick();await flush();
  assert.equal(h.controller.state.status,'idle');
  assert.equal(h.controller.state.timedOut,true);
  assert.equal(h.controller.sessionId,null);
  assert.equal(h.calls.filter(c=>c.type==='capture-stop').length,1);
  assert.equal(h.calls.filter(c=>c.type==='send').length,0);
  assert.equal((await h.controller.command('resume')).ok,false);
});

test('no new requests after sleep and an in-flight transcription is cancelled',async t=>{
  let calls=0,signal;
  const pending=deferred();
  const h=await started(t,{...timed,transcribe:async(s,b,o)=>{calls++;signal=o.signal;return pending.promise;}});
  const first=h.controller.onSegment(new Blob(['first']),{at:h.time()});
  h.advance(60000);
  await voice(h);
  assert.equal(signal.aborted,true);
  assert.equal(calls,1);
  pending.resolve('晚到的语音');
  assert.equal(await first,false);
  assert.equal(h.controller.state.pending,null);
  assert.equal(h.controller.state.status,'idle');
});

test('final candidate is clipped to session end, even if timer callback is delayed',async t=>{
  const h=await started(t,timed);
  const deadline=h.controller.state.deadline;
  h.advance(55000);await voice(h);
  const pending=h.controller.state.pending;
  assert.equal(pending.expiresAt,deadline);
  h.advance(5000);
  assert.equal((await h.controller.command('send-now',{candidateId:pending.id})).ok,false);
  assert.equal(h.calls.filter(c=>c.type==='send').length,0);
  assert.equal(h.controller.state.status,'idle');
});

test('reconnecting does not buy more time, a brand new session gets its own timer',async t=>{
  const h=await started(t,timed);
  const deadline=h.controller.state.deadline;
  h.advance(30000);
  h.controller.captureFailed=true;h.controller.engine.captureLost('断线');
  const recoveryId=h.controller.state.recoveryId;
  assert.equal((await h.controller.command('reconnect',{recoveryId})).ok,true);
  assert.equal(h.controller.state.deadline,deadline);
  h.advance(30000);await h.controller.tick();await flush();
  assert.equal(h.controller.state.timedOut,true);
  assert.equal((await h.controller.command('start',{mode:'review'})).ok,true);
  assert.equal(h.controller.state.deadline,h.time()+60000);
  assert.equal(normalizeSettings({sessionMinutes:99999}).sessionMinutes,1440);
  assert.equal(normalizeSettings({}).sessionMinutes,0);
});

test('desktop starts idle, exposes settings only through explicit get-state',async()=>{
  const h=harness();const result=await h.controller.command('get-state');
  assert.equal(result.ok,true);assert.equal(result.state.status,'idle');assert.equal(result.settings.chat.apiKey,'private-chat-key');
  assert.equal(h.calls.length,0);assert.doesNotMatch(JSON.stringify(h.emitted),/private-chat-key/);
});

test('desktop refuses missing room or keys without capturing audio',async()=>{
  const h=harness();assert.equal((await h.controller.command('start',{})).ok,false);
  await h.controller.setRoom({roomId:'123',title:'测试'});
  await h.controller.command('save-settings',{settings:normalizeSettings({})});
  assert.equal((await h.controller.command('start',{})).ok,false);
  assert.equal(h.calls.some(call=>call.type==='capture-start'),false);
});

test('account-based providers can start with no API key after their own readiness validation',async t=>{
  let validated=0;
  const h=harness({loadSettings:async()=>normalizeSettings({}),validateProviders:async()=>{validated++;}});
  t.after(()=>h.controller.command('stop'));
  await h.controller.setRoom({roomId:'123'});
  assert.equal((await h.controller.command('start')).ok,true);
  assert.equal(validated,1);assert.equal(h.controller.settings.chat.apiKey,'');
});

test('provider readiness error prevents attaching or capturing and cancelling readiness cannot revive start',async t=>{
  const waiting=deferred();const h=harness({validateProviders:()=>waiting.promise});
  t.after(()=>h.controller.command('stop'));
  await h.controller.setRoom({roomId:'123'});
  const start=h.controller.command('start');await flush();await h.controller.command('stop');
  waiting.resolve();assert.equal((await start).ok,false);
  assert.equal(h.calls.some(call=>call.type==='attach'||call.type==='capture-start'),false);
});

test('desktop attaches exactly the selected room and passes a session id to capture',async t=>{
  const h=await started(t);const attach=h.calls.find(call=>call.type==='attach');
  assert.equal(h.controller.state.status,'listening');assert.equal(attach.roomId,'123');
  assert.equal(h.calls.find(call=>call.type==='capture-start').sessionId,attach.sessionId);
  assert.equal(h.controller.state.mode,'review');
});

test('desktop waits for first voice transcription before using chat context',async t=>{
  let generations=0;const h=await started(t,{generate:async()=>{generations++;return candidate;}});
  h.controller.onRoomEvents([{id:'chat1',kind:'chat',user:'朋友',text:'洗碗真麻烦'}],h.controller.sessionId);
  await h.controller.tick();assert.equal(generations,0);
  await voice(h);assert.equal(generations,1);assert.equal(h.controller.state.pending.text,candidate.text);
  h.advance(6000);await h.controller.tick();assert.equal(h.calls.filter(call=>call.type==='send').length,0);
});

test('chat, interjections and subtitle credits cannot spend model calls during a long speech gap',async t=>{
  const requests=[];
  let text='今天准备一起洗碗';
  const h=await started(t,{transcribe:async()=>text,generate:async(_,events,options)=>{
    requests.push({events,replies:options.recentReplies});
    return requests.length===1?{action:'wait'}:candidate;
  }},'auto');
  const c=h.controller;
  await voice(h);
  h.advance(61_000);
  for(let i=0;i<12;i++){
    c.onLevel(0,c.sessionId);
    c.onRoomEvents([{id:'gap-'+i,text:'弹幕仍在刷新'+i}],c.sessionId);
    text=i%2?'嗯':'谢谢观看';
    await voice(h);
    h.advance(6000);
    await c.tick();
  }
  assert.equal(requests.length,1);
  assert.equal(c.state.status,'listening');
  assert.match(c.state.activity,/语音/);
  assert.equal(c.state.pending,null);
  assert.equal(h.calls.some(call=>call.type==='send'),false);
  text='现在讨论露营帐篷';
  await voice(h);
  assert.deepEqual(requests[1].events.map(event=>event.text),[text]);
  assert.deepEqual(requests[1].replies,[]);
  assert.equal(c.state.pending?.text,candidate.text);
  assert.equal(c.state.mode,'auto');
});

test('lost acknowledgements keep the minimum interval even after immediate resume',async t=>{
  let requests=0;
  const h=await started(t,{
    roomCommand:async type=>type==='send'?{ok:false,uncertain:true,error:'超时'}:{ok:true},
    generate:async()=>{requests++;return candidate;},
  });
  await voice(h);
  const c=h.controller;
  assert.equal((await c.command('send-now',{candidateId:c.state.pending.id})).ok,false);
  assert.equal(c.state.sentCount,0);
  assert.equal(c.state.sendAttempts,1);
  assert.equal((await c.command('resume')).ok,true);
  h.advance(44_999);
  await voice(h);
  assert.equal(requests,1);
  h.advance(1);
  await c.tick();
  assert.equal(requests,2);
  assert.equal(c.state.pending,null,'still suppress repetitions of the unconfirmed reply');
});

test('desktop auto mode uses real policy cooldown and countdown and sends once',async t=>{
  const h=await started(t,{},'auto');await voice(h);
  h.advance(4999);await h.controller.tick();assert.equal(h.calls.some(call=>call.type==='send'),false);
  h.advance(1);await h.controller.tick();await h.controller.tick();
  assert.equal(h.calls.filter(call=>call.type==='send').length,1);assert.equal(h.controller.state.sentCount,1);
  h.advance(1000);await voice(h);assert.equal(h.controller.state.pending,null);
});

test('desktop pause aborts generation and late completion cannot create a reply',async t=>{
  const answer=deferred();let signal;const h=await started(t,{generate:async(s,e,o)=>{signal=o.signal;return answer.promise;}});
  await h.controller.onSegment(new Blob(['wav']),{at:h.time()});await flush();
  await h.controller.command('pause');assert.equal(signal.aborted,true);
  answer.resolve(candidate);await flush();assert.equal(h.controller.state.pending,null);assert.equal(h.controller.state.status,'paused');
});

test('desktop stop dispatches cancel and detach before awaiting capture shutdown',async t=>{
  const shutdown=deferred();const calls=[];
  const h=await started(t,{roomCommand:async(type,payload)=>{calls.push({type,...payload});return {ok:true};},captureStop:()=>{calls.push({type:'capture-stop'});return shutdown.promise;}});
  const stopping=h.controller.command('stop');
  assert.equal(h.controller.state.status,'idle');
  assert.deepEqual(calls.slice(-3).map(call=>call.type),['cancel-send','detach','capture-stop']);
  shutdown.resolve();assert.equal((await stopping).ok,true);
});

test('desktop stop during capture startup cannot leave audio or revive the session',async t=>{
  const capture=deferred();let starts=0,stops=0;
  const h=harness({captureStart:async()=>{starts++;return capture.promise;},captureStop:async()=>{stops++;}});
  t.after(()=>h.controller.command('stop'));await h.controller.setRoom({roomId:'123',title:'测试'});
  const opening=h.controller.command('start');await flush();assert.equal(starts,1);
  const stopping=h.controller.command('stop');capture.resolve({ok:true});
  await stopping;assert.equal((await opening).ok,false);assert.equal(h.controller.state.status,'idle');assert.equal(h.controller.sessionId,null);assert.ok(stops>=2);
});

test('desktop late room attach is detached after cancellation',async t=>{
  const attached=deferred();const calls=[];let captureStarts=0;
  const h=harness({roomCommand:async(type,payload)=>{calls.push({type,...payload});return type==='attach'?attached.promise:{ok:true};},captureStart:async()=>{captureStarts++;return {ok:true};}});
  t.after(()=>h.controller.command('stop'));await h.controller.setRoom({roomId:'123',title:'测试'});
  const opening=h.controller.command('start');await flush();await h.controller.command('stop');
  const detachedBefore=calls.filter(call=>call.type==='detach').length;attached.resolve({ok:true});
  assert.equal((await opening).ok,false);assert.ok(calls.filter(call=>call.type==='detach').length>detachedBefore);assert.equal(captureStarts,0);
});

test('desktop cancellation while a send awaits confirmation cannot mark it sent',async t=>{
  const delivered=deferred();const calls=[];
  const h=await started(t,{roomCommand:async(type,payload)=>{calls.push({type,...payload});return type==='send'?delivered.promise:{ok:true};}});
  await voice(h);const sending=h.controller.command('send-now',{candidateId:h.controller.state.pending?.id});await flush();
  await h.controller.command('cancel');delivered.resolve({ok:true});
  assert.equal((await sending).ok,false);assert.equal(h.controller.state.sentCount,0);assert.equal(h.controller.state.pending,null);
  assert.ok(calls.some(call=>call.type==='cancel-send'));
});

test('desktop audio queue retains only the latest waiting segment',async t=>{
  const first=deferred(),texts=[];
  const h=await started(t,{transcribe:async(s,blob)=>{const text=await blob.text();texts.push(text);return texts.length===1?first.promise:'新话题';}});
  const work=h.controller.onSegment(new Blob(['first']),{at:h.time()});await flush();
  h.advance(1000);await h.controller.onSegment(new Blob(['middle']),{at:h.time()});
  h.advance(1000);await h.controller.onSegment(new Blob(['latest']),{at:h.time()});
  first.resolve('第一段');await work;await flush();assert.deepEqual(texts,['first','latest']);
});

test('desktop pending chat request does not block new transcription',async t=>{
  const answer=deferred();let count=0;
  const h=await started(t,{generate:async()=>answer.promise,transcribe:async()=>{count++;return '主播正在接着说话';}});
  await h.controller.onSegment(new Blob(['one']),{at:h.time()});await flush();
  h.advance(1000);await h.controller.onSegment(new Blob(['two']),{at:h.time()});assert.equal(count,2);
  answer.resolve(candidate);await flush();assert.equal(h.controller.state.pending?.text,candidate.text);
});

test('desktop pause and resume discard old audio and require fresh voice',async t=>{
  let count=0;const h=await started(t,{transcribe:async()=>{count++;return '新的语音';}});
  const before=h.time();await h.controller.command('pause');h.advance(5000);await h.controller.command('resume');
  await h.controller.onSegment(new Blob(['old']),{at:before});assert.equal(count,0);
  h.controller.onRoomEvents([{id:'chat2',text:'弹幕',user:'观众'}],h.controller.sessionId);await h.controller.tick();assert.equal(h.controller.state.pending,null);
  await voice(h);assert.equal(count,1);
});

test('desktop capture loss requires a new start instead of pretending resume succeeded',async t=>{
  const h=await started(t);h.controller.onCaptureEnded(new Error('音轨断开'),h.controller.sessionId);
  assert.equal(h.controller.state.status,'paused');assert.equal((await h.controller.command('resume')).ok,false);
});

test('explicit reconnect rotates the session and preserves attempts in review mode',async t=>{
  const h=await started(t,{},'auto');
  const c=h.controller, old=c.sessionId;
  await voice(h);
  const previous=c.state.pending.id;
  assert.equal((await c.command('send-now',{candidateId:previous})).ok,true);
  c.onCaptureEnded(new Error('音轨断开'),old);
  assert.ok(c.state.recoveryId);
  assert.equal((await c.command('reconnect',{recoveryId:'stale'})).ok,false);
  const payload={recoveryId:c.state.recoveryId};
  const results=await Promise.all([c.command('reconnect',payload),c.command('reconnect',payload)]);
  assert.equal(results.filter(result=>result.ok).length,1);
  assert.notEqual(c.sessionId,old);
  assert.equal(c.state.mode,'review');
  assert.equal(c.state.sendAttempts,1);assert.equal(c.state.sentCount,1);
  assert.equal(c.state.pending,null);assert.deepEqual(c.state.events,[]);
  c.onCaptureEnded(new Error('迟到的错误'),old);
  assert.equal(c.state.status,'listening');
  assert.equal(await c.onSegment(new Blob(['wav']),{sessionId:old,at:h.time()}),false);
  assert.equal((await c.command('send-now',{candidateId:previous})).ok,false);
  assert.equal(h.calls.filter(call=>call.type==='capture-start').length,2);
  assert.equal(h.calls.filter(call=>call.type==='send').length,1);
});

test('stop or room change while closing the failed capture cancels a reconnect',async t=>{
  for(const action of ['stop','change-room']){
    const closing=deferred();
    const h=await started(t,{captureStop:()=>closing.promise});
    const c=h.controller;
    c.onCaptureEnded(new Error('断开'),c.sessionId);
    const reconnect=c.command('reconnect',{recoveryId:c.state.recoveryId});
    const cancel=action==='stop'?c.command('stop'):c.setRoom({roomId:'789'});
    closing.resolve();
    assert.equal((await reconnect).ok,false);
    await cancel;
    assert.equal(c.sessionId,null);
    assert.equal(h.calls.filter(call=>call.type==='capture-start').length,1);
  }
});

test('desktop ignores events from an old session and a room change stops capture',async t=>{
  const h=await started(t);const old=h.controller.sessionId;
  await h.controller.setRoom({roomId:'456',title:'另一个房间'});
  h.controller.onRoomEvents([{id:'old',text:'旧消息',user:'观众'}],old);
  assert.equal(h.controller.state.status,'idle');assert.equal(h.controller.state.room.roomId,'456');assert.equal(h.controller.state.events.length,0);
  assert.ok(h.calls.some(call=>call.type==='capture-stop'));
});

test('desktop clear-data stops, clears saved settings and removes context and room',async t=>{
  const h=await started(t);await voice(h);assert.ok(h.controller.state.events.length);
  assert.equal((await h.controller.command('clear-data')).ok,true);
  const result=await h.controller.command('get-state');assert.equal(result.state.room,null);assert.deepEqual(result.state.events,[]);assert.deepEqual(result.state.logs,[]);assert.equal(result.settings.chat.apiKey,'');
});

test('desktop does not emit configured secrets even when injected transport errors contain them',async t=>{
  const h=await started(t,{generate:async()=>{throw Error('private-chat-key failed');}});await voice(h);
  assert.equal(h.controller.state.status,'paused');assert.doesNotMatch(JSON.stringify(h.emitted),/private-chat-key|private-audio-key/);
});

test('desktop saving settings while live is rejected and unknown commands fail closed',async t=>{
  const h=await started(t);
  assert.equal((await h.controller.command('save-settings',{settings:normalizeSettings({})})).ok,false);
  assert.equal((await h.controller.command('unknown')).ok,false);
  assert.equal(h.getSaved().chat.apiKey,'private-chat-key');
});

test('desktop concurrent start with an explicit room cannot open two captures',async t=>{
  let captures=0;const h=harness({captureStart:async()=>{captures++;return {ok:true};}});t.after(()=>h.controller.command('stop'));
  const first=h.controller.command('start',{room:{roomId:'123',title:'测试'}});
  const second=h.controller.command('start',{room:{roomId:'123',title:'测试'}});
  const results=await Promise.all([first,second]);
  assert.equal(results.filter(result=>result.ok).length,1);assert.equal(captures,1);
});

test('desktop malformed saved configuration becomes a visible error without rejecting startup readiness',async()=>{
  const h=harness({loadSettings:async()=>({chat:{baseUrl:'http://untrusted.example/v1'}})});
  await assert.doesNotReject(h.controller.ready);
  const result=await h.controller.command('get-state');assert.equal(result.ok,true);assert.match(result.state.error,/API 地址/);assert.equal(result.state.status,'error');assert.equal(result.settings.chat.apiKey,'');
  assert.equal((await h.controller.command('clear-data')).ok,true);
  assert.equal((await h.controller.command('get-state')).state.status,'idle');
});

test('desktop failed audio shutdown is reported without leaking transport details',async t=>{
  const h=await started(t,{captureStop:async()=>{throw Error('private-audio-key audio device failed');}});
  const result=await h.controller.command('stop');assert.equal(result.ok,false);assert.match(result.error,/audio device failed/);assert.doesNotMatch(result.error,/private-audio-key/);
});

test('settings connection tests use the same isolated fetch as live API calls', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected default network'); });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options.method]);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    const data = options.method === 'GET'
      ? {data:[{id:'gpt-4o-mini-transcribe'}]} : {choices:[{message:{content:'OK'}}]};
    return Response.json(data);
  };
  const h = harness({fetchImpl});
  assert.equal((await h.controller.command('test-api',{kind:'chat'})).ok,true);
  assert.equal((await h.controller.command('test-api',{kind:'transcription'})).ok,true);
  assert.deepEqual(calls.map(([url]) => new URL(url).pathname), ['/v1/chat/completions','/v1/models']);
});

const oneSend = {
  loadSettings:async()=>normalizeSettings({sendLimit:1}),
  validateProviders:async()=>{},
};

test('an automatic session stops generating and aborts queued transcription at its send limit',async t=>{
  const pending=deferred();
  let segments=0,signal;
  const h=await started(t,{...oneSend,transcribe:async(s,b,o)=>{
    if(++segments===1)return '我都是攒两顿的碗一起洗';
    signal=o.signal;return pending.promise;
  }},'auto');
  await voice(h);
  const transcribing=h.controller.onSegment(new Blob(['wav']),{at:h.time()});
  await h.controller.onSegment(new Blob(['queued']),{at:h.time()});
  h.advance(5000);await h.controller.tick();
  assert.equal(signal.aborted,true);
  pending.resolve('新话题不能触发接话');
  assert.equal(await transcribing,false);
  assert.equal(h.controller.state.status,'paused');
  assert.equal(h.controller.state.sendAttempts,1);
  assert.equal(h.controller.state.sentCount,1);
  assert.match((await h.controller.command('resume')).error,/上限/);
  h.advance(60000);await voice(h);await h.controller.tick();
  assert.equal(segments,2);
  assert.equal(h.calls.filter(c=>c.type==='send').length,1);
  await h.controller.command('stop');
  assert.equal((await h.controller.command('start',{mode:'review'})).ok,true);
  assert.equal(h.controller.state.sendAttempts,0);
  assert.equal(h.controller.state.sentCount,0);
  assert.equal(h.controller.state.sendLimit,1);
});

test('review mode counts the attempt even if the acknowledgement is lost',async t=>{
  const h=await started(t,{...oneSend,roomCommand:async type=>type==='send'?{ok:false,uncertain:true,error:'未确认'}:{ok:true}});
  await voice(h);
  assert.equal((await h.controller.command('send-now',{candidateId:h.controller.state.pending?.id})).ok,false);
  assert.equal(h.controller.state.sentCount,0);
  assert.equal(h.controller.state.sendAttempts,1);
  assert.equal(h.controller.state.error,'未确认');
  assert.match((await h.controller.command('resume')).error,/上限/);
  assert.match((await h.controller.command('send-now',{candidateId:h.controller.state.pending?.id})).error,/上限/);
});

test('sleep severs an in-flight send: a delayed acknowledgement cannot mutate the manual restart',async t=>{
  const pending=deferred();
  const h=await started(t,{roomCommand:async type=>type==='send'?pending.promise:{ok:true}});
  const c=h.controller;
  await voice(h);const sending=c.command('send-now',{candidateId:c.state.pending.id});
  await c.powerEvent('suspend');await c.powerEvent('resume');
  assert((await c.command('start',{powerEpoch:c.state.power.epoch,mode:'auto'})).ok);
  const nextSession=c.sessionId;
  pending.resolve({ok:true});assert.equal((await sending).ok,false);
  assert.equal(c.sessionId,nextSession);assert.equal(c.state.sentCount,0);
  assert.equal(c.state.status,'listening');assert.equal(c.state.mode,'review');
});

test('an unconfirmed capture shutdown must be retried before a manual restart',async t=>{
  let blocked=true;
  const h=await started(t,{captureStop:async()=>({ok:!blocked})});
  const c=h.controller;
  assert.equal((await c.powerEvent('suspend')).ok,false);await c.powerEvent('resume');
  const payload={powerEpoch:c.state.power.epoch,mode:'auto'};
  assert.match((await c.command('start',payload)).error,/关闭未确认/);
  blocked=false;assert((await c.command('stop')).ok);
  assert((await c.command('start',payload)).ok);assert.equal(c.state.mode,'review');
});

test('pause and late acknowledgement cannot reopen a spent session',async t=>{
  const pending=deferred();
  const h=await started(t,{...oneSend,roomCommand:async type=>type==='send'?pending.promise:{ok:true}});
  await voice(h);
  const sending=h.controller.command('send-now',{candidateId:h.controller.state.pending?.id});
  await h.controller.command('pause');
  assert.match((await h.controller.command('resume')).error,/上限/);
  pending.resolve({ok:true});
  assert.equal((await sending).ok,false);
  assert.equal(h.controller.state.status,'paused');
  assert.equal(h.controller.state.sendAttempts,1);
  assert.equal(h.controller.state.sentCount,0);
});

test('cancelling before dispatch leaves the full budget, including after pause and resume',async t=>{
  const h=await started(t,oneSend,'auto');
  await voice(h);
  assert.ok(h.controller.state.pending);
  await h.controller.command('cancel');
  await h.controller.command('pause');
  assert.equal((await h.controller.command('resume')).ok,true);
  assert.equal(h.controller.state.sendAttempts,0);
  assert.equal(h.controller.state.status,'listening');
});

test('send limit defaults to unlimited and constrains explicit budgets',()=>{
  assert.equal(normalizeSettings({}).sendLimit,0);
  assert.equal(normalizeSettings({sendLimit:'9'}).sendLimit,9);
  assert.equal(normalizeSettings({sendLimit:1000}).sendLimit,999);
});

test('only the exact reviewed suggestion may be sent, even across restarts', async t=>{
  const h=await started(t);
  await voice(h);
  const old=h.controller.state.pending.id;
  await h.controller.command('stop');
  await h.controller.command('start',{mode:'review'});
  await voice(h);
  const active=h.controller.state.pending;
  for (const payload of [{candidateId:old}, {}, {candidateId:'unknown'}]) {
    assert.equal((await h.controller.command('send-now',payload)).ok,false);
    assert.equal(h.controller.state.sendAttempts,0);
    assert.deepEqual(h.controller.state.pending,active);
  }
  assert.equal((await h.controller.command('send-now',{candidateId:active.id})).ok,true);
  const sends=h.calls.filter(c=>c.type==='send');
  assert.equal(sends.length,1);
  assert.equal(sends[0].messageId,active.id);
  assert.equal(sends[0].expiresAt,active.expiresAt);
});
