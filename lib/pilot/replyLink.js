// One-click reply: a link that opens X's reply box on the original post with the draft already filled in.
// A human still presses Post, so nothing is sent automatically (X restricts unsolicited automated replies).
// Returns null unless there is a numeric post id and a non-empty draft.
export function replyIntentUrl({ tweetId, tweetUrl, text } = {}) {
  const id = String(tweetId ?? String(tweetUrl ?? '').match(/status\/(\d+)/)?.[1] ?? '');
  const body = String(text ?? '').trim();
  if (!/^\d+$/.test(id) || !body) return null;
  return `https://x.com/intent/post?in_reply_to=${id}&text=${encodeURIComponent(body)}`;
}
