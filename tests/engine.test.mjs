import test from 'node:test';
import assert from 'node:assert/strict';
import { CompanionEngine } from '../extension/core/engine.js';
import { ConversationPolicy } from '../extension/core/policy.js';

function harness(generate) {
  let time = 100_000; const sent = [];
  const policy = new ConversationPolicy({nickname:'搭子'});
  const engine = new CompanionEngine({settings:{countdownSec:5,maxLength:30}, policy, generate, send: async text=>{sent.push(text);return {ok:true};}, emit:()=>{}, now:()=>time});
  engine.start({mode:'auto',sessionId:'s1',room:{roomId:'123'}});
  return {engine,sent,advance:n=>{time+=n;}};
}
const reply = {action:'reply',text:'家务也开始批量处理啦',reason:'接当前话题',scene:'chat',confidence:0.9,respondsToSelf:false};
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
    if(mode==='review'){assert.equal(h.sent.length,0);await h.engine.sendNow();}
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
  assert.equal((await h.engine.sendNow()).ok,false);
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
  h.advance(6000);await h.engine.tick();assert.equal(h.sent.length,0);h.engine.stop();await h.engine.sendNow();assert.equal(h.sent.length,0);
});
