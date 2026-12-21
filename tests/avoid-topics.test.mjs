import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, topicFilter } from '../extension/core/settings.js';
import { CompanionEngine } from '../extension/core/engine.js';
import { ConversationPolicy } from '../extension/core/policy.js';
import { prepareReply } from '../extension/core/provider.js';

const settings=normalizeSettings({avoidTopics:'私人地址\nBrand 42'});
const reply={action:'reply',text:'今天唱得很棒呀',reason:'热场',point:'听唱歌',scene:'chat',confidence:.9,respondsToSelf:false};
function room(generate){
  let time=1e6;
  const sent=[],policy=new ConversationPolicy(settings);
  const engine=new CompanionEngine({settings,policy,generate,send:async text=>{sent.push(text);return {ok:true};},emit:()=>{},now:()=>time});
  engine.start({mode:'auto',sessionId:'fixture',room:{roomId:'1'}});
  return {engine,sent,advance:n=>{time+=n;},event:(kind,text,user='')=>engine.addEvents([{kind,text,user,at:time}])};
}
test('literal local matching normalizes width, punctuation, spacing, case and zero width characters',()=>{
  const match=topicFilter('私人地址\r\nBrand 42\n\nBrand 42');
  for(const text of ['分享私\u200b人，地址','ＢＲＡＮＤ-４２','brand42'])assert.ok(match(text),text);
  assert.equal(match('brand43'),false);
  assert.equal(topicFilter('')('brand42'),false);
  assert.equal(normalizeSettings().avoidTopics,'');
  assert.throws(()=>normalizeSettings({avoidTopics:'...\n秘密'}),/标点/);
  assert.throws(()=>normalizeSettings({avoidTopics:'a'.repeat(2001)}),/2000/);
});
test('omit matching fields and history before building chat requests, with source numbers rebuilt',()=>{
  const data=prepareReply({...settings,roomNotes:'秘密 私人地址',nickname:'brand42',style:'brand42'},[
    {kind:'speech',text:'刚刚唱的是哪首歌？',at:1},
    {kind:'chat',text:'我的私人地址',at:2},
    {kind:'chat',text:'歌曲',user:'brand42',at:3},
    {kind:'chat',text:'好的',at:4}
  ],{roomTitle:'私人地址',recentReplies:[{text:'brand42',point:'测试'}]});
  const msg=JSON.parse(data.messages[1].content);
  assert.doesNotMatch(data.messages[1].content,/私人地址|brand|秘密|avoidTopics/i);
  assert.deepEqual(msg.events.map(e=>e.ref),[1,2]);
  assert.deepEqual(data.sources,[1,2]);
  assert.deepEqual(msg.recentReplies,[]);
});
test('skipped chat stays out of context and a blocked speech turn cancels a countdown until fresh speech',async()=>{
  const calls=[];
  const h=room(async(_,context)=>{calls.push(context);return reply;});
  h.event('speech','现在准备唱首歌');h.event('chat','你有私人地址吗');
  await h.engine.tick();
  assert.equal(calls[0].length,1);
  assert.ok(h.engine.state.pending);
  h.event('speech','聊聊私 人 地 址');h.advance(6000);h.event('chat','好的');
  await h.engine.tick();
  assert.equal(h.engine.state.pending,null);
  assert.equal(h.sent.length,0);
  assert.equal(calls.length,1);
  assert.equal(h.engine.state.sendAttempts,0);
  h.event('speech','今天来讲讲画画');await h.engine.tick();
  assert.deepEqual(calls[1].map(e=>e.text),['好的','今天来讲讲画画']);
  assert.doesNotMatch(JSON.stringify(h.engine.state),/私人地址|私 人/);
});
test('a late generation cannot survive the arrival of a blocked speech segment',async()=>{
  let resolve,signal;
  const h=room(async(_,events,options)=>{signal=options.signal;return new Promise(r=>{resolve=r;});});
  h.event('speech','下一首唱什么');
  const work=h.engine.tick();
  h.event('speech','聊聊私人地址');
  assert.equal(signal.aborted,true);resolve(reply);await work;
  assert.equal(h.engine.state.pending,null);
  assert.equal(h.sent.length,0);
});
test('blocked model text, topic or reason never becomes a candidate or appears in the log',async()=>{
  for (const field of ['text','point','reason','wait']) {
    const h=room(async()=>field==='wait'?{action:'wait',reason:'brand42'}:{...reply,[field]:'brand42'});
    h.event('speech','下一首唱什么');await h.engine.tick();h.advance(7000);await h.engine.tick();
    assert.equal(h.engine.state.pending,null);
    assert.equal(h.sent.length,0);
    assert.doesNotMatch(JSON.stringify(h.engine.state),/brand42/i);
  }
});
