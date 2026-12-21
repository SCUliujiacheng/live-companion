import { normalizeSettings, topicFilter } from './settings.js';

const CONTEXT_MS = 120_000;
const FRESH_MS = 15_000;
const DUPLICATE_MS = 10 * 60_000;
const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
const comparable = value => clean(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const particles = new Set('的 了 是 吗 嘛 呢 吧 呀 啊 呗 啦 哦 喔 这 那 一个 这个 那个 还 也 也要 就 都 真 挺 很'.split(' '));

function similar(a, b) {
  const left = comparable(a);
  const right = comparable(b);
  if (!left || !right) return false;
  if (left === right) return true;
  // Ignore tiny padding edits around an otherwise identical sentence.
  const shorter = left.length < right.length ? left : right;
  const longer = left.length < right.length ? right : left;
  return shorter.length >= 6 && longer.includes(shorter) && shorter.length / longer.length >= 0.8;
}

// Word order and conversational padding can change while the observation stays
// the same. Require nearly all of the shorter sentence's content words; merely
// sharing a subject is normal in an ongoing conversation.
function contentWords(text) {
  const normalized = clean(text).normalize('NFKC').toLowerCase().replace(/(\d+)\s*[块塊元圆圓]/gu, '$1元');
  return new Set(Array.from(words.segment(normalized))
    .filter(({ segment, isWordLike }) => isWordLike && !particles.has(segment))
    .map(({ segment }) => segment));
}

function repeatsDetail(left, right) {
  if (similar(left, right)) return true;
  if (!left || !right) return false;
  const a = contentWords(left), b = contentWords(right);
  const smaller = Math.min(a.size, b.size), larger = Math.max(a.size, b.size);
  if (smaller < 3) return false;
  const shared = [...a].filter(word => b.has(word)).length;
  return shared / smaller >= 0.9 && shared / larger >= 0.5;
}

export class ConversationPolicy {
  constructor(settings = {}) {
    this.settings = normalizeSettings(settings);
    this.avoids = topicFilter(this.settings.avoidTopics);
    this.events = [];
    this.sent = [];
    this.replies = [];
    this.lastSentAt = -Infinity;
    this._sequence = 0;
    this._consumedSequence = 0;
    this._pending = false;
    this._cancelUntil = -Infinity;
    this._ids = new Set();
  }

  get sequence() { return this._sequence; }

  // Preserve local repetition/rate limits across a break, but do not put
  // earlier speech, chat or suggested replies back into a provider request.
  resetContext() {
    this.events = [];
    this._ids.clear();
    this._consumedSequence = this._sequence;
    for (const reply of this.replies) reply.localOnly = true;
  }

  recentReplies(now = Date.now()) {
    return this.replies.filter(reply => !reply.localOnly && now - reply.at <= DUPLICATE_MS)
      .slice(-12).map(({ text, point, status }) => ({ text, point, status }));
  }

  addEvent(event) {
    if (!event || !['speech', 'chat', 'self'].includes(event.kind)) return false;
    const text = clean(event.text).slice(0, 2000);
    const at = Number(event.at);
    if (!text || !Number.isFinite(at)) return false;
    const id = String(event.id || `${event.kind}:${at}:${text}`);
    if (this._ids.has(id)) return false;
    let kind = event.kind;
    const user = clean(event.user).slice(0, 80);
    const ownName = this.settings.nickname && comparable(user) === comparable(this.settings.nickname);
    const echo = this.sent.some(sent => {
      if (at < sent.at || at - sent.at > DUPLICATE_MS) return false;
      const sentKey = comparable(sent.text);
      return similar(sent.text, text) || (kind === 'speech' && sentKey.length >= 6 && comparable(text).includes(sentKey));
    });
    if (ownName || echo) kind = 'self';
    // Keep individual chat messages visible, but a room repeating the same
    // line is not new evidence for another paid model call.
    const repeated = kind === 'chat' && this.events.some(previous =>
      previous.kind === 'chat' && previous.text === text && Math.abs(at - previous.at) <= FRESH_MS);
    this.events.push({ id, kind, text, user, at });
    this._ids.add(id);
    if (kind !== 'self' && !repeated) this._sequence++;
    if (this.events.length > 100) {
      // A burst of chat must not evict all the broadcaster's words. Retain up
      // to eight recent speech segments within the same total event budget.
      let index = 0;
      const oldest = this.events[0];
      if (oldest.kind === 'speech' && at - oldest.at <= CONTEXT_MS &&
          this.events.filter(item => item.kind === 'speech').length <= 8) {
        index = this.events.findIndex(item => item.kind !== 'speech');
      }
      this._ids.delete(this.events.splice(index, 1)[0].id);
    }
    return true;
  }

  getContext(now = Date.now()) {
    return this.events.filter(event => now - event.at <= CONTEXT_MS && event.at <= now + 1000).map(event => ({ ...event }));
  }

  eligible(now, sequence) {
    return !this._pending && now >= this._cancelUntil && now - this.lastSentAt >= this.settings.minIntervalSec * 1000 &&
      sequence > this._consumedSequence && sequence <= this._sequence;
  }

  canGenerate(now = Date.now()) {
    if (!this.eligible(now, this._sequence)) return false;
    return this.events.some(event => event.kind !== 'self' && event.at <= now + 1000 && now - event.at <= FRESH_MS);
  }

  consider(candidate, now = Date.now(), throughSequence) {
    // A snapshot already met the 15s freshness gate before the network call.
    // Its lifetime, including model latency, is checked by the engine on return.
    const eligible = throughSequence === undefined ? this.canGenerate(now) : this.eligible(now, throughSequence);
    if (!eligible) return { ok: false, reason: '等待新的有效话题，或仍在发言间隔内' };
    this._consumedSequence = throughSequence ?? this._sequence;
    if (!candidate || candidate.action !== 'reply') return { ok: false, reason: '暂时安静，等待合适的接话时机' };
    if (candidate.scene !== 'chat') return { ok: false, reason: '唱歌或场景不确定，暂不插话' };
    if (typeof candidate.confidence !== 'number' || !Number.isFinite(candidate.confidence) || candidate.confidence < 0.65) return { ok: false, reason: '接话把握不足' };
    if (candidate.respondsToSelf !== false) return { ok: false, reason: '避免回应自己的弹幕或主播念弹幕' };
    const text = clean(candidate.text);
    if ([text, candidate.reason, candidate.point].some(this.avoids)) {
      return { ok: false, reason: '已按本机避开话题设置跳过这条回复' };
    }
    if (!text || [...text].length > this.settings.maxLength) return { ok: false, reason: '回复为空或超过字数上限' };
    if (/https?:\/\/|www\./i.test(text)) return { ok: false, reason: '自动回复不发送链接' };
    if (this.sent.some(sent => now - sent.at <= DUPLICATE_MS && similar(sent.text, text))) return { ok: false, reason: '这句话刚刚说过，避免复读' };
    const point = clean(candidate.point).slice(0, 80);
    if (this.replies.some(prior => now - prior.at <= DUPLICATE_MS &&
        (repeatsDetail(text, prior.text) || repeatsDetail(point, prior.point)))) {
      return { ok: false, reason: '刚刚已经接过同一层意思，等新的细节' };
    }
    this.replies = [...this.replies.filter(reply => now - reply.at <= DUPLICATE_MS), { text, point, status: 'offered', at: now }].slice(-30);
    this._pending = true;
    return { ok: true, text, reason: clean(candidate.reason).slice(0, 160) || '接住当前话题' };
  }

  markSent(text, now = Date.now()) {
    this._pending = false;
    this.lastSentAt = now;
    this.sent = this.sent.filter(sent => now - sent.at <= DUPLICATE_MS);
    this.sent.push({ text: clean(text), at: now });
    if (this.sent.length > 30) this.sent.shift();
    const offered = this.replies.at(-1);
    if (offered?.text === clean(text) && offered.status === 'offered') {
      offered.status = 'sent';
      offered.at = now;
    } else {
      this.replies = [...this.replies, { text: clean(text), point: '', status: 'sent', at: now }].slice(-30);
    }
    this.addEvent({ id: `sent:${now}:${this.sent.length}`, kind: 'self', text, user: this.settings.nickname, at: now });
  }

  cancelPending(now = Date.now(), throughSequence = this._sequence, cooldownMs = 3000) {
    this._pending = false;
    this._consumedSequence = throughSequence;
    this._cancelUntil = now + cooldownMs;
  }
}
