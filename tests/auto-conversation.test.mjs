import test from 'node:test';
import assert from 'node:assert/strict';
import { CompanionEngine } from '../extension/core/engine.js';
import { ConversationPolicy } from '../extension/core/policy.js';
import { generateReply } from '../extension/core/provider.js';
import { normalizeSettings } from '../extension/core/settings.js';

test('automatic conversation remembers the delivered point and drops an obsolete countdown before the next send', async () => {
  const settings = normalizeSettings({ chat: { apiKey: 'fixture' }, countdownSec: 5 });
  const policy = new ConversationPolicy(settings);
  const delivered = [];
  const requests = [];
  const replies = [
    ['蘸糖的苹果一个20块啊', '糖苹果价格二十元'],
    ['一个糖苹果居然要二十元', '糖苹果价格二十元'],
    ['切块装杯里看着挺精致的', '苹果切块装杯'],
    ['草莓的酸配糖衣刚好', '草莓和糖衣的口味'],
  ];
  let now = 100_000;
  async function fetchImpl(_url, options) {
    const { messages } = JSON.parse(options.body);
    const input = JSON.parse(messages.find(message => message.role === 'user').content);
    const [text, point] = replies[requests.length];
    requests.push(input);
    const candidate = {
      action: 'reply', text, point, source: input.currentSources.at(-1),
      reason: '接当前细节', scene: 'chat', confidence: 0.95, respondsToSelf: false,
    };
    return Response.json({ choices: [{ message: { content: JSON.stringify(candidate) } }] });
  }
  const engine = new CompanionEngine({
    settings, policy, now: () => now, emit: () => {},
    generate: (settings, events, options) => generateReply(settings, events, { ...options, fetchImpl }),
    send: async text => { delivered.push(text); return { ok: true }; },
  });
  const hear = (kind, text) => engine.addEvents([{ id: String(now), kind, text, at: now }]);
  const advance = async ms => { now += ms; await engine.tick(); };
  engine.start({ mode: 'auto', sessionId: 'test', room: { roomId: '42' } });
  hear('speech', '蘸糖的苹果一个卖20块');
  await engine.tick();
  await advance(5_000);
  assert.deepEqual(delivered, [replies[0][0]]);

  now += 46_000;
  hear('chat', '这个苹果要二十块？');
  await engine.tick();
  assert.ok(requests[1].recentReplies.some(item => item.text === delivered[0] && item.status === 'sent'));
  assert.equal(engine.state.pending, null);

  now += 5_000;
  hear('speech', '苹果切成小块装进漂亮的小杯子');
  await engine.tick();
  assert.equal(engine.state.pending?.text, replies[2][0]);
  now += 4_000;
  hear('speech', '我倒想吃草莓的糖葫芦');
  assert.equal(engine.state.pending, null);
  await advance(4_000);
  await advance(5_000);
  assert.deepEqual(delivered, [replies[0][0], replies[3][0]]);
  assert.equal(engine.state.sentCount, 2);
});
