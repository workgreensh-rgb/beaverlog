import test from 'node:test';
import assert from 'node:assert/strict';
import { tradeGroupKey, groupKeyFromBody, groupTotals, groupedDisplayPost, addTradeReason } from '../api/_tradegroup.js';
import { computePerformance } from '../api/_perf.js';

const date = '2026-12-01';
const base = { side: '매수', symbol: 'PANW', currency: 'USD' };
const key = tradeGroupKey(base, false, date);
const makePost = (id, qty, price, minute, reason = '(답장 대기)') => ({
  id, title: `매수 PANW ${qty}주 @${price}`,
  body: `[체결] 매수 · PANW · ${qty}주 · $${price}\n[통화] USD\n[기록시각] 2026-12-01 10:${minute} KST\n[사유] ${reason}\n[묶음] ${key}\n---\n[원문] 예시 문자 ${id}`,
  posted_at: `2026-12-01T01:${minute}:00Z`, updated_at: `2026-12-01T01:${minute}:00Z`,
});

test('same-day same-side fills share a group; sells and next-day fills do not', () => {
  assert.equal(tradeGroupKey(base, false, date), key);
  assert.notEqual(tradeGroupKey({ ...base, side: '매도' }, false, date), key);
  assert.notEqual(tradeGroupKey(base, false, '2026-12-02'), key);
  assert.equal(groupKeyFromBody(makePost(1, 10, 180, '00').body), key);
});

test('three alerts can show cumulative fills while archive shows one card', () => {
  const posts = [makePost(1, 10, 180, '00'), makePost(2, 20, 182, '01'), makePost(3, 2, 181, '02')];
  // A reply to any alert points to the first fill's journal post.
  posts[0].body = addTradeReason(posts[0].body, '분할 진입');
  assert.deepEqual(posts.map((_, i) => groupTotals(posts.slice(0, i + 1)).qty), [10, 30, 32]);
  const display = groupedDisplayPost(posts);
  assert.match(display.title, /32주 @181\.3125/);
  assert.match(display.body, /32주 · \$181\.3125 · 금액 \$5,802/);
  assert.match(display.body, /\[체결내역\] 1\. 10주 @180 \/ 2\. 20주 @182 \/ 3\. 2주 @181/);
  assert.match(display.body, /\[사유\] 분할 진입/);
  assert.equal(display.id, 1);
  assert.equal(computePerformance(posts).open[0].entries.length, 3);
});
