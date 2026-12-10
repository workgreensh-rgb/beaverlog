import test from 'node:test';
import assert from 'node:assert/strict';
import { validateManual, validateNote, buildManualPost, applyNote, parseTradePost, postedAtFor, tradeAmount, cleanReason, kstToday, brokerOf } from '../wt-core.js';
import { computePerformance, parsePost } from '../api/_perf.js';
import { groupedDisplayPost, tradeGroupKey, addTradeReason } from '../api/_tradegroup.js';

const base = { broker: '교보', side: '매수', name: '가상전자', code: '999990', price: 1000, qty: 10, date: '2026-12-09', type: '신규 진입', reason: '테스트 논리' };

test('수기 체결 검증: 필수값·정수 수량·미래 날짜·유형은 방향별', () => {
  assert.equal(validateManual(base, '2026-12-10').ok, true);
  assert.equal(validateManual({ ...base, qty: 1.5 }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, price: 0 }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, price: 10.123 }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, date: '2026-12-11' }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, date: '2026-02-30' }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, type: '익절' }, '2026-12-10').ok, false); // 매수에 매도 유형
  assert.equal(validateManual({ ...base, side: '매도', type: '익절' }, '2026-12-10').ok, true);
  assert.equal(validateManual({ ...base, reason: '  ' }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, broker: '키움' }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, name: '가상[전자]' }, '2026-12-10').ok, false);
  assert.equal(validateManual({ ...base, code: '' }, '2026-12-10').ok, true); // 코드 없이 직접 입력 허용
});

test('수기 체결 본문은 기존 공개 수익률 계산기·사이트 카드 형식과 호환', () => {
  const { title, body } = buildManualPost(base, { stamp: '2026-12-10 11:30' });
  assert.equal(title, '매수 가상전자 10주 @1000');
  assert.match(body, /^\[체결\] 매수 · 가상전자 \(999990\) · 10주 · 1,000원 · 금액 10,000원$/m);
  assert.match(body, /^\[증권사\] 교보$/m);
  assert.match(body, /^\[유형\] 신규 진입$/m);
  const ev = parsePost({ id: 1, title, body, posted_at: '2026-12-09T06:30:00Z' });
  assert.deepEqual([ev.side, ev.name, ev.code, ev.qty, ev.price, ev.currency, ev.reason], ['매수', '가상전자', '999990', 10, 1000, 'KRW', '테스트 논리']);
  const sell = buildManualPost({ ...base, side: '매도', price: 1100, type: '익절', date: '2026-12-10' }, { stamp: '2026-12-10 11:40' });
  const perf = computePerformance([{ id: 1, title, body, posted_at: '2026-12-09T06:30:00Z' }, { id: 2, ...sell, posted_at: '2026-12-10T02:40:00Z' }], () => 1);
  assert.equal(perf.closed[0].returnPct, 10);
  assert.equal(perf.summary.cumulativeReturnPct, 10);
});

test('체결금액 자동 계산과 체결일 → posted_at', () => {
  assert.equal(tradeAmount(7, 71300), 499100);
  assert.equal(tradeAmount(3, 10.55), 31.65);
  assert.equal(postedAtFor('2026-12-01', new Date('2026-12-10T02:00:00Z')), '2026-12-01T06:30:00.000Z');
  const now = new Date('2026-12-10T02:00:00Z');
  assert.equal(postedAtFor(kstToday(now), now), now.toISOString());
  assert.equal(kstToday(new Date('2026-12-09T15:30:00Z')), '2026-12-10'); // KST 자정 이후
});

const autoBody = '[체결] 매수 · 가상건설 (999991) · 10주 · 5,000원\n[통화] KRW\n[기록시각] 2026-12-10 09:01 KST\n[사유] (답장 대기)\n---\n[원문] 가상 문자';

test('자동 체결 기록에 유형·사유 반영: 다른 줄·원문 보존, 재작성은 교체', () => {
  const b1 = applyNote(autoBody, '신규 진입', '수주 모멘텀');
  assert.match(b1, /\[유형\] 신규 진입\n\[사유\] 수주 모멘텀\n---\n\[원문\] 가상 문자$/);
  assert.ok(b1.startsWith('[체결] 매수 · 가상건설 (999991)'));
  const b2 = applyNote(b1, '추가 매수', '두 줄\n이유');
  assert.equal((b2.match(/\[유형\]/g) || []).length, 1);
  assert.match(b2, /\[유형\] 추가 매수\n\[사유\] 두 줄\n이유\n---/);
  assert.equal(parsePost({ id: 1, title: '매수 가상건설 10주 @5000', body: b2, posted_at: '2026-12-10T00:01:00Z' }).reason, '두 줄');
  // 사유가 다른 태그 줄로 오인되지 않음
  assert.equal(cleanReason('[공개제외]\n---'), '［공개제외]\n—');
  const b3 = applyNote(autoBody, '기타', '[공개제외] 시도');
  assert.doesNotMatch(b3, /^\[공개제외\]/m);
  // 답장으로 추가 메모가 있던 기록도 유지
  const withMemo = addTradeReason(addTradeReason(autoBody, '첫 사유'), '메모');
  const b4 = applyNote(withMemo, '재진입', '새 사유');
  assert.match(b4, /\[사유\] 새 사유\n\[추가 메모\] 메모/);
});

test('기록 해석: 증권사 표기(자동 체결 = 삼성), 이유 대기 상태', () => {
  const p = parseTradePost({ tg_msg_id: 'trade:abc:1', title: '매수 가상건설 10주 @5000', body: autoBody });
  assert.deepEqual([p.side, p.name, p.qty, p.price, p.broker, p.type, p.reason, p.date], ['매수', '가상건설', 10, 5000, '삼성', '', '', '2026-12-10']);
  assert.equal(brokerOf({ tg_msg_id: 'wt:x', body: '[증권사] 교보' }), '교보');
  assert.equal(brokerOf({ tg_msg_id: '123:4', body: '' }), '');
});

test('분할 체결 묶음 표시에 증권사·유형 유지', () => {
  const key = tradeGroupKey({ side: '매수', symbol: '가상건설', code: '999991', currency: 'KRW' }, false, '2026-12-10');
  const mk = (id, qty, px, body) => ({ id, title: `매수 가상건설 ${qty}주 @${px}`, body: `${body}\n[묶음] ${key}\n---\n[원문] 문자${id}`.replace('\n---\n[원문] 가상 문자', ''), posted_at: `2026-12-10T00:0${id}:00Z`, updated_at: `2026-12-10T00:0${id}:00Z` });
  const first = applyNote(autoBody, '신규 진입', '분할 진입');
  const posts = [mk(1, 10, 5000, first.split('\n---\n')[0]), mk(2, 10, 5100, autoBody.split('\n---\n')[0])];
  const d = groupedDisplayPost(posts);
  assert.match(d.body, /\[유형\] 신규 진입\n\[사유\] 분할 진입/);
  assert.match(d.title, /20주 @5050/);
});

test('유형·사유만 작성 검증', () => {
  assert.equal(validateNote('매수', { type: '물타기', reason: 'x' }).ok, true);
  assert.equal(validateNote('매도', { type: '물타기', reason: 'x' }).ok, false);
  assert.equal(validateNote('매도', { type: '손절', reason: '' }).ok, false);
  assert.equal(validateNote('매도', { type: '손절', reason: 'a'.repeat(1001) }).ok, false);
});

test('수기 기록 정정: 종목·수량·단가·체결일·증권사 줄만 바꾸고 나머지 줄 보존, 제목·금액 재계산', async () => {
  const { applyManualEdit, isEditableManual } = await import('../wt-core.js');
  const orig = buildManualPost({ ...base, side: '매도', type: '손절', name: '가상레버리지', code: '', price: 16000, qty: 3000, date: '2026-12-10' }, { stamp: '2026-12-10 11:30' });
  const body0 = orig.body.replace('[입력] 미니앱 수기', '[입력] 미니앱 수기\n[섹터] 반도체'); // 사용자가 넣은 제어 줄 보존 확인
  const ed = applyManualEdit(body0, { broker: '교보', side: '매도', name: '가상전자', code: '999990', price: 15500, qty: 300, date: '2026-12-09', type: '손절', reason: '정정 사유\n둘째 줄' }, { stamp: '2026-12-10 19:40' });
  assert.equal(ed.title, '매도 가상전자 300주 @15500');
  assert.match(ed.body, /^\[체결\] 매도 · 가상전자 \(999990\) · 300주 · 15,500원 · 금액 4,650,000원$/m);
  assert.match(ed.body, /^\[체결일\] 2026-12-09$/m);
  assert.match(ed.body, /^\[기록시각\] 2026-12-10 11:30 KST\n\[수정시각\] 2026-12-10 19:40 KST$/m);
  assert.match(ed.body, /^\[섹터\] 반도체$/m);
  assert.match(ed.body, /\n---\n\[원문\] \(수기 입력 · 체결 문자 없음\)$/);
  assert.equal((ed.body.match(/^\[체결\]/gm) || []).length, 1);
  assert.equal((ed.body.match(/^\[유형\]/gm) || []).length, 1);
  const p = parseTradePost({ title: ed.title, body: ed.body, tg_msg_id: 'wt:x' });
  assert.deepEqual([p.side, p.name, p.code, p.qty, p.price, p.date, p.broker, p.type, p.reason, p.manual], ['매도', '가상전자', '999990', 300, 15500, '2026-12-09', '교보', '손절', '정정 사유\n둘째 줄', true]);
  const ev = parsePost({ id: 1, title: ed.title, body: ed.body, posted_at: '2026-12-09T06:30:00Z' });
  assert.deepEqual([ev.qty, ev.price, ev.code], [300, 15500, '999990']);
  // 같은 값으로 다시 적용(스탬프 없음) → 본문 동일 = 멱등
  const again = applyManualEdit(ed.body, { broker: '교보', side: '매도', name: '가상전자', code: '999990', price: 15500, qty: 300, date: '2026-12-09', type: '손절', reason: '정정 사유\n둘째 줄' });
  assert.equal(again.body, ed.body);
  // 수정 가능 판정: 수기(wt:)만. 삼성 자동(trade:)·분할 묶음·[입력] 없는 기록은 잠금
  assert.equal(isEditableManual({ key: 'wt:abc', manual: true, fills: 1 }), true);
  assert.equal(isEditableManual({ key: 'trade:1', manual: false, fills: 1 }), false);
  assert.equal(isEditableManual({ key: 'trade:1', manual: true, fills: 1 }), false);
  assert.equal(isEditableManual({ key: 'wt:abc', manual: true, fills: 2 }), false);
  assert.equal(isEditableManual({ key: 'wt:abc', manual: false, fills: 1 }), false);
});

test('수기 기록 정정: 실현 성과가 정정 값으로 다시 계산된다', async () => {
  const { applyManualEdit } = await import('../wt-core.js');
  const buy = buildManualPost(base, { stamp: '2026-12-09 10:00' });
  const sell = buildManualPost({ ...base, side: '매도', price: 1100, type: '익절', date: '2026-12-10' }, { stamp: '2026-12-10 11:40' });
  const fixed = applyManualEdit(sell.body, { ...base, side: '매도', price: 1200, type: '익절', date: '2026-12-10' }, { stamp: '2026-12-10 12:00' });
  const perf = computePerformance([{ id: 1, ...buy, posted_at: '2026-12-09T06:30:00Z' }, { id: 2, ...fixed, posted_at: '2026-12-10T02:40:00Z' }], () => 1);
  assert.equal(perf.closed.length, 1);
  assert.equal(perf.closed[0].returnPct, 20);
});
