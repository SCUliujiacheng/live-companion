import test from 'node:test';
import assert from 'node:assert/strict';
import { CompanionEngine } from '../extension/core/engine.js';
import { ConversationPolicy } from '../extension/core/policy.js';
import { prepareReply } from '../extension/core/provider.js';

function harness(generate) {
  let time = 100_000; const sent = [];
  const policy = new ConversationPolicy({nickname:'搭子'});
  const engine = new CompanionEngine({settings:{countdownSec:5,maxLength:30}, policy, generate, send: async text=>{sent.push(text);return {ok:true};}, emit:()=>{}, now:()=>time});
  engine.start({mode:'auto',sessionId:'s1',room:{roomId:'123'}});
  return {engine,sent,advance:n=>{time+=n;}};
}
const reply = {action:'reply',text:'家务也开始批量处理啦',reason:'接当前话题',scene:'chat',confidence:0.9,respondsToSelf:false};
test('a fresh topic after pause or music excludes earlier speech, chat and candidates from model input',async()=>{
  for(const reason of ['pause','music']){
    const payloads=[];
    const h=harness(async(_settings,context,options)=>{
      payloads.push({context,recentReplies:options.recentReplies});
      return reply;
    });
    h.engine.addEvents([{id:'1',kind:'speech',text:'暂停前的内容',at:100000}]);
    await h.engine.tick();
    if(reason==='pause')h.engine.pause();else h.engine.setSinging(true);
    h.engine.addEvents([{id:'2',kind:'chat',text:'暂停期间的内容',at:101000}]);
    if(reason==='pause')h.engine.resume();else h.engine.setSinging(false);
    h.advance(5000);
    h.engine.addEvents([{id:'3',kind:'speech',text:'现在的话题',at:105000}]);
    await h.engine.tick();
    assert.deepEqual(payloads[1].context.map(e=>e.text),['现在的话题']);
    assert.deepEqual(payloads[1].recentReplies,[]);
    assert.equal(h.engine.state.pending,null,'local duplicate protection should still work');
  }
});
test('chat before clear speech, credits and self echoes do not unlock the conversation',async()=>{
  let requests=0;
  const h=harness(async()=>{requests++;return reply;});
  h.engine.policy.markSent('我也想吃草莓糖葫芦',40_000);
  h.engine.addEvents([
    {id:'chat',kind:'chat',text:'好久不见',at:100_000},
    {id:'credit',kind:'speech',text:'谢谢观看',at:100_000},
    {id:'echo',kind:'speech',text:'我也想吃草莓糖葫芦',at:100_000},
  ]);
  await h.engine.tick();
  assert.equal(requests,0);
  h.advance(60_000);await h.engine.tick();
  assert.equal(h.engine.state.waitingForVoice,true);
  h.engine.addEvents([{id:'host',kind:'speech',text:'来聊聊露营装备',at:160_000}]);
  await h.engine.tick();
  assert.equal(requests,1);
  assert.equal(h.engine.state.waitingForVoice,false);
});

test('speech deadline limits delayed chat, review clicks and pending auto replies in real time',async()=>{
  for(const mode of ['review','auto','in-flight']){
    let finish,signal;
    const h=harness(async(_,events,options)=>{
      if(events.length===1)return {action:'wait'};
      signal=options.signal;
      if(mode==='in-flight')return new Promise(resolve=>{finish=resolve;});
      return reply;
    });
    h.engine.state.mode=mode==='review'?'review':'auto';
    h.engine.addEvents([{id:'voice',kind:'speech',text:'准备去露营',at:95_000}]);
    await h.engine.tick();
    h.advance(49_000);
    h.engine.addEvents([{id:'chat',kind:'chat',text:'我也想去',at:149_000}]);
    const generating=h.engine.tick();
    if(mode!=='in-flight'){
      await generating;
      const p=h.engine.state.pending;
      assert.equal(p.expiresAt,155_000);
      h.advance(6000);
      if(mode==='review')assert.equal((await h.engine.sendNow(p.id)).ok,false);
      await h.engine.tick();
    }else{
      h.advance(6000);
      await h.engine.tick();
      assert.equal(signal.aborted,true);
      finish(reply);await generating;
    }
    assert.equal(h.engine.state.waitingForVoice,true);
    assert.equal(h.engine.state.pending,null);
    assert.deepEqual(h.sent,[]);
  }
});

test('pause invalidates a reply whose model request finishes late',async()=>{
  let resolve; const h=harness(()=>new Promise(r=>{resolve=r;}));
  h.engine.addEvents([{id:'1',kind:'speech',text:'攒两顿碗一起洗',at:100000}]);
  const task=h.engine.tick(); h.engine.pause(); resolve(reply); await task;
  h.advance(10000); await h.engine.tick(); assert.equal(h.engine.state.pending,null); assert.deepEqual(h.sent,[]);
});
test('explicit topic change cancels a pending old-topic message before countdown',async()=>{
  const h=harness(async()=>reply); h.engine.addEvents([{id:'1',kind:'speech',text:'洗碗',at:100000}]);
  await h.engine.tick(); assert.ok(h.engine.state.pending);
  h.advance(1000); h.engine.addEvents([{id:'2',kind:'speech',text:'说回今天的天气',at:101000}]);
  assert.equal(h.engine.state.pending,null); assert.deepEqual(h.sent,[]);
});
test('ongoing commentary permits both review and auto replies from a live snapshot',async()=>{
  for(const mode of ['review','auto']){
    let resolve;
    const h=harness(()=>new Promise(done=>{resolve=done;}));
    h.engine.state.mode=mode;
    h.engine.addEvents([{id:'1',kind:'speech',text:'攒两顿的碗一起洗',at:100000}]);
    const task=h.engine.tick();
    h.advance(4000);
    h.engine.addEvents([{id:'2',kind:'speech',text:'一锅水就够了',at:104000}]);
    resolve(reply);
    await task;
    assert.equal(h.engine.state.pending?.text,reply.text);
    h.advance(5000);
    h.engine.addEvents([{id:'3',kind:'speech',text:'都洗完再去买菜',at:109000}]);
    await h.engine.tick();
    if(mode==='review'){assert.equal(h.sent.length,0);await h.engine.sendNow(h.engine.state.pending?.id);}
    assert.deepEqual(h.sent,[reply.text]);
  }
});
test('generation receives the active room title and its cancellation signal',async()=>{
  let options;
  const h=harness(async(_settings,_events,received)=>{options=received;return reply;});
  h.engine.start({mode:'review',sessionId:'s1',room:{roomId:'34',title:'现场解说'}});
  h.engine.addEvents([{id:'1',kind:'speech',text:'本回合即将结束',at:100000}]);
  await h.engine.tick();
  assert.equal(options.roomTitle,'现场解说');
  assert.ok(options.signal instanceof AbortSignal);
});
test('fresh chat cannot keep a slow answer to an expired snapshot alive',async()=>{
  let resolve;
  const h=harness(()=>new Promise(done=>{resolve=done;}));
  h.engine.addEvents([{id:'1',kind:'speech',text:'今天洗碗',at:100000}]);
  const task=h.engine.tick();
  h.advance(31000);
  h.engine.addEvents([{id:'2',kind:'chat',text:'天气怎么样',at:131000}]);
  resolve(reply);await task;
  assert.equal(h.engine.state.pending,null);
  assert.deepEqual(h.sent,[]);
  h.advance(3100);
  assert.equal(h.engine.policy.canGenerate(134100),true);
});
test('expires a pending answer against the source time even before its own timer ends',async()=>{
  const h=harness(async()=>reply);
  h.engine.addEvents([{id:'1',kind:'speech',text:'今天洗碗',at:86000}]);
  await h.engine.tick();
  assert.equal(h.engine.state.pending?.expiresAt,116000);
  h.advance(17000);
  assert.equal((await h.engine.sendNow(h.engine.state.pending?.id)).ok,false);
  assert.equal(h.engine.state.pending,null);
  assert.deepEqual(h.sent,[]);
});
test('recognition and model latency may exceed the request start gate within the source lifetime',async()=>{
  let resolve;
  const h=harness(()=>new Promise(done=>{resolve=done;}));
  h.engine.addEvents([{id:'speech',kind:'speech',text:'攒两顿的碗一起洗',at:88000}]);
  const request=h.engine.tick();
  h.advance(5000);
  resolve(reply);await request;
  assert.equal(h.engine.state.pending?.text,reply.text);
  h.advance(5000);await h.engine.tick();
  assert.deepEqual(h.sent,[reply.text]);
});
test('a later chat timestamp cannot conceal a topic change delayed by transcription',async()=>{
  const h=harness(async()=>reply);
  h.engine.addEvents([
    {id:'old-speech',kind:'speech',text:'今天洗碗',at:92000},
    {id:'new-chat',kind:'chat',text:'用洗碗机吗',at:100000},
  ]);
  await h.engine.tick();
  h.advance(2000);
  h.engine.addEvents([{id:'new-speech',kind:'speech',text:'换个话题吧',at:98000}]);
  assert.equal(h.engine.state.pending,null);
});
test('a natural new topic retires an in-flight reply even if the model ignores cancellation',async()=>{
  let resolveOld;
  const generated=[];
  const strawberry={...reply,text:'草莓的酸味配糖衣正好'};
  const h=harness((_settings,context)=>{
    generated.push(context.at(-1).text);
    return generated.length===1 ? new Promise(done=>{resolveOld=done;}) : strawberry;
  });
  h.engine.addEvents([{id:'apple',kind:'speech',text:'苹果切成小块放进漂亮的小杯子',at:100000}]);
  const obsolete=h.engine.tick();
  h.advance(4000);
  h.engine.addEvents([{id:'strawberry',kind:'speech',text:'我想吃那种草莓的糖葫芦',at:104000}]);
  h.advance(3500);await h.engine.tick();
  resolveOld({...reply,text:'小杯子装苹果看着精致'});await obsolete;
  assert.equal(h.engine.state.pending?.text,strawberry.text);
  h.advance(5000);await h.engine.tick();
  assert.deepEqual(h.sent,[strawberry.text]);
});
test('late ASR before automatic dispatch cancels the old subject without consuming the new source',async()=>{
  const h=harness(async()=>reply);
  h.engine.addEvents([
    {id:'speech',kind:'speech',text:'我把切好的苹果装杯子了',at:94000},
    {id:'chat',kind:'chat',text:'这个杯子真漂亮',at:100000},
  ]);
  await h.engine.tick();
  h.advance(4999);
  h.engine.addEvents([{id:'weather',kind:'speech',text:'但是天太冷了，每次都不想从被窝里出来',at:99000}]);
  assert.equal(h.engine.state.pending,null);
  assert.equal(h.engine.policy.canGenerate(104999),true);
  h.advance(1);await h.engine.tick();assert.deepEqual(h.sent,[]);
});
test('chat bursts, filler ASR and out-of-order older speech keep a current countdown intact',async()=>{
  const h=harness(async()=>reply);
  h.engine.addEvents([{id:'apple',kind:'speech',text:'苹果切成小块放进漂亮的小杯子',at:100000}]);
  await h.engine.tick();h.advance(4000);
  h.engine.addEvents([
    ...Array.from({length:12},(_,i)=>({id:'chat'+i,kind:'chat',text:'说说今晚的天气 '+i,at:104000})),
    {id:'filler',kind:'speech',text:'对对对，嗯，就是这样',at:103500},
    {id:'late',kind:'speech',text:'今晚很冷要躲在被窝里',at:95000},
    {id:'detail',kind:'speech',text:'小杯子摆满一盘看着好看',at:104000},
  ]);
  h.advance(1000);await h.engine.tick();
  assert.deepEqual(h.sent,[reply.text]);
});
test('shared framing words or a lone incidental noun do not keep a stale reply alive',async()=>{
  for(const [before,after] of [
    ['今天我想吃糖苹果','今天我想出去散步'],
    ['我觉得这款苹果切块装杯挺好看','我觉得天冷还是想钻被窝'],
    ['在学校门口新开的小吃店买了杯奶茶','学校的游泳队比赛拿第一名'],
    ['I went hiking up a mountain','I started learning to play a piano'],
  ]){
    const h=harness(async()=>reply);
    h.engine.addEvents([{id:'old',kind:'speech',text:before,at:100000}]);
    await h.engine.tick();assert.ok(h.engine.state.pending);
    h.advance(2000);h.engine.addEvents([{id:'new',kind:'speech',text:after,at:102000}]);
    assert.equal(h.engine.state.pending,null,after);
  }
});
test('a standalone ASR credit cannot cancel automatic delivery or become the next model source',async()=>{
  for(const credit of ['字幕製作人', '字幕制作：', '謝謝收看。', 'Thanks for watching!']){
    const h=harness(async()=>reply);
    h.engine.addEvents([{id:'host',kind:'speech',text:'打这个可能有点吵',at:100000}]);
    await h.engine.tick();
    h.advance(4800);
    h.engine.addEvents([{id:'asr',kind:'speech',text:credit,at:104800}]);
    const {messages}=prepareReply({},h.engine.state.events);
    const input=JSON.parse(messages[1].content);
    assert.deepEqual(input.currentSources,[1],credit);
    h.advance(200);await h.engine.tick();assert.deepEqual(h.sent,[reply.text],credit);
  }
});
test('a real discussion of subtitles or an English topic can still replace the subject',async()=>{
  for(const line of ['我想把字幕调大一点','那个字幕制作人是谁呀','I started learning to play the piano']){
    const h=harness(async()=>reply);
    h.engine.addEvents([{id:'host',kind:'speech',text:'打这个可能有点吵',at:100000}]);
    await h.engine.tick();h.advance(4800);
    h.engine.addEvents([{id:'new',kind:'speech',text:line,at:104800}]);
    const {messages}=prepareReply({},h.engine.state.events);
    assert.deepEqual(JSON.parse(messages[1].content).currentSources,[2],line);
    assert.equal(h.engine.state.pending,null,line);
  }
});
test('a manual self message and a clearly announced new round cancel old answers',async()=>{
  for(const event of [
    {kind:'chat',user:'搭子',text:'我已经回了'},
    {kind:'speech',text:'新回合开始了'},
  ]){
    const h=harness(async()=>reply);
    h.engine.addEvents([{id:'1',kind:'speech',text:'刚才那回合打完了',at:100000}]);
    await h.engine.tick();
    h.advance(3000);
    h.engine.addEvents([{id:'2',at:103000,...event}]);
    assert.equal(h.engine.state.pending,null);
    h.advance(2500);await h.engine.tick();
    assert.deepEqual(h.sent,[]);
  }
});
test('frequent activity updates during one sustained utterance do not postpone every tick',async()=>{
  const h=harness(async()=>reply);
  h.engine.addEvents([{id:'1',kind:'speech',text:'今天洗碗',at:100000}]);
  for(let i=0;i<4;i++){
    h.engine.setActivity({speaking:true});
    await h.engine.tick();
    h.advance(500);
  }
  assert.equal(h.engine.state.pending?.text,reply.text);
});
test('automatic message waits its countdown and sends once',async()=>{
  const h=harness(async()=>reply); h.engine.addEvents([{id:'1',kind:'speech',text:'洗碗',at:100000}]);
  await h.engine.tick(); h.advance(4999); await h.engine.tick(); assert.equal(h.sent.length,0);
  h.advance(1); await h.engine.tick(); await h.engine.tick(); assert.equal(h.sent.length,1);
});
test('uncertain send pauses and is never automatically retried',async()=>{
  let attempts=0; const h=harness(async()=>reply); h.engine.send=async()=>{attempts++;return {ok:false,uncertain:true,error:'未确认送达'};};
  h.engine.addEvents([{id:'1',kind:'speech',text:'洗碗',at:100000}]); await h.engine.tick(); h.advance(5001);
  await h.engine.tick(); h.advance(60000); await h.engine.tick(); assert.equal(attempts,1);assert.equal(h.engine.state.status,'paused');
});
test('review mode never sends on timer, and stop makes send-now inert',async()=>{
  const h=harness(async()=>reply); h.engine.state.mode='review'; h.engine.addEvents([{id:'1',kind:'speech',text:'洗碗',at:100000}]);await h.engine.tick();
  h.advance(6000);await h.engine.tick();assert.equal(h.sent.length,0);h.engine.stop();await h.engine.sendNow(h.engine.state.pending?.id);assert.equal(h.sent.length,0);
});
