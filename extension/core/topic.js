// Word boundaries keep common particles from making unrelated Chinese utterances
// match. A short interjection or ASR loop carries no reliable change of subject.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const filler = new Set((
  '我 我们 我們 你 你们 你們 他 她 它 是 的 地 得 了 吗 嗎 呢 啊 呀 哦 嗯 呃 哈 诶 欸 哎 ' +
  '这个 這個 那个 那個 这些 這些 那些 一种 一種 这种 這種 那种 那種 这样 這樣 那样 那樣 ' +
  '就是 其实 其實 然后 然後 所以 但是 因为 因為 好像 感觉 感覺 有点 有點 应该 應該 ' +
  '今天 昨天 明天 现在 現在 刚才 剛才 我想 我觉得 我覺得 觉得 覺得 喜欢 喜歡 还是 還是 ' +
  '对 對 好 是的 对的 對的 好的 真的 确实 確實 怎么 怎麼 什么 甚麼 什麼 好吧 ' +
  '就 也 都 很 挺 太 在 从 從 再去 还 還 又 和 跟 把 到 来 來 去 着 著 点 點 ' +
  'i you we it a an is the and but that this to for on in of yeah yep just um uh like'
).split(' '));

// Whisper sometimes emits a complete subtitle credit or end card in a gap.
// Match the whole fragment so a real conversation about captions stays usable.
const transcriptCredit = /^(?:(?:中文)?字幕(?:[制製]作(?:人|者)?|翻[译譯]|校[对對])|字幕由amaraorg社[区區]提供|(?:[谢謝]{2}|感[谢謝])(?:收看|[观觀]看)|(?:thanks|thankyou)forwatching)$/u;

function contentWords(text) {
  const words = new Set();
  const raw = String(text || '').normalize('NFKC').toLowerCase().replace(/\[[^\]]*\]/g, '');
  if (transcriptCredit.test(raw.replace(/[\s\p{P}]/gu, ''))) return words;
  if (/^(\S{1,12}?)(?:\1){3,}[\s。！!？?]*$/u.test(raw.trim())) return words;
  for (const { segment, isWordLike } of segmenter.segment(raw)) {
    if (isWordLike && !filler.has(segment) && !/^[哈啊哦嗯呃嘿噢呀诶欸对對是]+$/u.test(segment)) words.add(segment);
  }
  return words;
}

export function hasSpeechContent(text) {
  return [...contentWords(text)].join('').length >= 2;
}

const announcedChange = /换个话题|換個話題|说回|說回|不聊这个了|不聊這個了|(?:新(?:的|一)?|下一)(?:个|個)?回合(?:开始|開始|来了|來了)|(?:现在|現在|接下来|接下來)(?:我们|我們|我)?(?:来|來)?唱/;

export function supersedesSpeech(text, sourceTexts) {
  if (announcedChange.test(text)) return true;
  const words = contentWords(text);
  const characters = new Set([...words].join(''));
  // Fragments such as “一锅水就够了” often complete the preceding thought.
  // Wait for actual new detail before retiring a reply already in flight.
  if (characters.size < 4) return false;
  return !sourceTexts.some(source => {
    const previous = contentWords(source);
    const sharedWords = [...words].filter(word => previous.has(word));
    if (sharedWords.length >= 2 && sharedWords.length / words.size >= 0.4) return true;
    const earlierChars = new Set([...previous].join(''));
    const sharedChars = [...characters].filter(char => /\p{Script=Han}/u.test(char) && earlierChars.has(char)).length;
    if (characters.size <= 4 && sharedChars === 1) return true;
    // ASR may split a compound differently across chunks. Require enough of
    // the new detail to carry forward, even when an old noun appears verbatim.
    return sharedChars >= 2 && sharedChars / characters.size >= 0.3;
  });
}
