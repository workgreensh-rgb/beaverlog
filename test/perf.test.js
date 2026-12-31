import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFill, detectCurrency } from '../api/_parse.js';
import { computePerformance, parsePost } from '../api/_perf.js';

// 모든 문자·수치는 가상 예시
const sms = (name, tail = '10주 15,000원') => `[Web발신]\n[삼성증권] 매수체결\n${name}\n${tail}`;
const post = (id, title, body, at) => ({ id, title, body, posted_at: at });
const fx = (c) => ({ KRW: 1, USD: 1400, JPY: 9.2 }[c]);

test('국내 상장 해외지수 ETF는 원화로 판정, 티커를 지어내지 않음', () => {
  for (const n of ['TIGER 미국S&P500', 'KODEX 미국나스닥100', 'ACE 일본TOPIX레버리지', 'KODEX 미국달러선물', 'KODEX 중국본토A50']) {
    const f = parseFill(sms(n));
    assert.equal(f.currency, 'KRW', n);
    assert.equal(f.symbol, n, n);
  }
  assert.equal(parseFill(sms('TIGER 반도체TOP10레버리지')).currency, 'KRW');
});

test('해외 체결은 기존처럼 외화·티커', () => {
  assert.equal(detectCurrency('NVDA 10주 $120'), 'USD');
  assert.equal(detectCurrency('엔비디아 10주 120.5달러'), 'USD');
  assert.equal(detectCurrency('홍콩 텐센트 100주 HKD 380'), 'HKD');
  assert.equal(detectCurrency('일본 도요타 100주 2,800엔'), 'JPY');
  const f = parseFill('[삼성증권] 해외주식 매도체결\nPANW 5주\n체결가 $200.5');
  assert.deepEqual([f.currency, f.symbol, f.price], ['USD', 'PANW', 200.5]);
  const g = parseFill('[삼성증권] 해외주식 매수체결 미국 BRK.B 2주 $480');
  assert.equal(g.symbol, 'BRK.B');
});

test('과거 기록: [통화] USD로 저장된 국내 ETF는 원문으로 다시 읽어 보정하고 알림', () => {
  const raw = sms('TIGER 미국S&P500');
  const p = post(1, '매수 S 10주 @15000', `[체결] 매수 · S · 10주 · $15,000\n[통화] USD\n---\n[원문] ${raw}`, '2026-11-01T01:00:00Z');
  const issues = [];
  const e = parsePost(p, issues);
  assert.deepEqual([e.currency, e.name, e.fixed], ['KRW', 'TIGER 미국S&P500', true]);
  assert.equal(issues[0].type, 'currency_fixed');
  // [통화수정]이 있으면 사람이 정한 값을 그대로 쓴다
  const q = parsePost({ ...p, body: p.body.replace('[통화] USD', '[통화] USD\n[통화수정] USD') });
  assert.equal(q.currency, 'USD');
  // 실제 미국 종목 기록은 바뀌지 않는다
  const us = parsePost(post(2, '매수 NVDA 10주 @120', '[통화] USD\n---\n[원문] [삼성증권] 해외주식 매수체결 NVDA 10주 $120', '2026-11-01T01:00:00Z'));
  assert.deepEqual([us.currency, us.name, us.fixed], ['USD', 'NVDA', false]);
});

test('통화 보정 후 성과: 원가 비중이 원화 기준으로 계산됨', () => {
  const P = [
    post(1, '매수 KODEX 반도체 100주 @10000', '[통화] KRW\n---\n[원문] x', '2026-11-01T01:00:00Z'),
    post(2, '매도 KODEX 반도체 100주 @11000', '[통화] KRW\n---\n[원문] x', '2026-11-10T01:00:00Z'),
    post(3, '매수 ACE 일본TOPIX레버리지 100주 @15000', `[통화] JPY\n---\n[원문] ${sms('ACE 일본TOPIX레버리지', '100주 15,000원')}`, '2026-11-01T01:00:00Z'),
    post(4, '매도 ACE 일본TOPIX레버리지 100주 @12000', `[통화] JPY\n---\n[원문] ${sms('ACE 일본TOPIX레버리지', '100주 12,000원').replace('매수체결', '매도체결')}`, '2026-11-10T01:00:00Z'),
  ];
  const r = computePerformance(P, fx);
  assert.equal(r.summary.cumulativeReturnPct, -8); // (10만 − 30만) ÷ 250만
  assert.equal(r.stocks.find((s) => s.name.startsWith('ACE')).currency, 'KRW');
});

test('삼성 자동 매수(코드 없음)와 교보 수기 매도(코드)는 ATLAS 코드로 같은 종목 처리', () => {
  const P = [
    post(1, '매수 TIGER 반도체TOP10레버리지 30주 @14000', '[체결] 매수 · TIGER 반도체TOP10레버리지 · 30주 · 14,000원\n[통화] KRW\n---\n[원문] x', '2026-11-20T01:00:00Z'),
    post(2, '매도 TIGER 반도체TOP10레버리지 30주 @16000', '[체결] 매도 · TIGER 반도체TOP10레버리지 (999991) · 30주 · 16,000원 · 금액 480,000원\n[통화] KRW\n[입력] 미니앱 수기\n---\n[원문] x', '2026-12-01T06:30:00Z'),
  ];
  const before = computePerformance(P, fx);
  assert.equal(before.open.length, 1);
  assert.equal(before.issues[0].type, 'unmatched_sell'); // 코드표가 없으면 조용히 빠지지 않고 알림
  const codeOf = (n) => (n.replace(/\s/g, '').toUpperCase() === 'TIGER반도체TOP10레버리지' ? '999991' : null);
  const after = computePerformance(P, fx, () => null, codeOf);
  assert.equal(after.open.length, 0);
  assert.equal(after.rounds[0].returnPct, 14.29);
  assert.equal(after.issues.length, 0);
  // 띄어쓰기만 다른 이름도 같은 종목
  const sp = computePerformance([P[0], { ...P[1], title: '매도 TIGER반도체TOP10레버리지 30주 @16000', body: '[통화] KRW\n---\n[원문] x' }], fx);
  assert.equal(sp.open.length, 0);
});

test('분할매도: 매매 단위로 1건, 같은 날 같은 단가 체결은 한 줄로 묶음', () => {
  const P = [
    post(1, '매수 PANW 10주 @180', '[통화] USD\n[사유] 보안 수요\n---\n[원문] x', '2026-11-01T14:00:00Z'),
    post(2, '매수 PANW 10주 @190', '[통화] USD\n---\n[원문] x', '2026-11-02T14:00:00Z'),
    post(3, '매도 PANW 5주 @200', '[통화] USD\n[사유] 일부 차익\n---\n[원문] x', '2026-11-20T14:00:00Z'),
    post(4, '매도 PANW 5주 @200', '[통화] USD\n---\n[원문] x', '2026-11-20T14:05:00Z'),
    post(5, '매도 PANW 10주 @210', '[통화] USD\n[사유] 목표가 도달\n---\n[원문] x', '2026-11-25T14:00:00Z'),
  ];
  const r = computePerformance(P, fx);
  assert.equal(r.summary.closedTrades, 1);
  assert.equal(r.summary.sellFills, 3);
  assert.equal(r.summary.winRatePct, 100);
  const c = r.rounds[0];
  assert.equal(c.returnPct, 10.81); // (10×15 + 10×25) ÷ (20×185)
  assert.deepEqual([c.buyCount, c.sellCount, c.firstBuyReason, c.lastSellReason], [2, 3, '보안 수요', '목표가 도달']);
  assert.equal(c.steps.length, 4);
  assert.equal(c.steps[2].fills, 2);
});

test('중복 의심 체결은 성과에서 빠지고 확인 필요로 표시', () => {
  const P = [
    post(1, '매수 가상전자 10주 @1000', '[통화] KRW\n---\n[원문] x', '2026-11-01T01:00:00Z'),
    post(2, '매수 가상전자 10주 @1000', '[통화] KRW\n[중복의심] 60초 안에 같은 체결 문자 재수신\n---\n[원문] x', '2026-11-01T01:00:20Z'),
    post(3, '매도 가상전자 10주 @1100', '[통화] KRW\n---\n[원문] x', '2026-11-02T01:00:00Z'),
  ];
  const r = computePerformance(P, fx);
  assert.equal(r.open.length, 0);
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].type, 'duplicate');
  const ok = computePerformance([P[0], { ...P[1], body: P[1].body + '\n[중복아님]' }, P[2]], fx);
  assert.equal(ok.open.length, 1); // 실제 분할 체결로 확인되면 다시 포함
});

test('원화 손익률은 환차 포함', () => {
  const r = computePerformance([
    post(1, '매수 NVDA 10주 @100', '[통화] USD\n---\n[원문] x', '2026-11-01T14:00:00Z'),
    post(2, '매도 NVDA 10주 @110', '[통화] USD\n---\n[원문] x', '2026-11-20T14:00:00Z'),
  ], (c, d) => (c === 'USD' ? (d < '2026-11-10' ? 1400 : 1470) : 1));
  assert.equal(r.summary.cumulativeReturnPct, 10);
  assert.equal(r.summary.krwReturnPct, 15.5); // 110×1470 ÷ (100×1400) − 1
});

test('ATLAS 종목표에서 국내 이름 → 코드', async () => {
  process.env.DATABASE_URL ||= 'postgresql://u:p@host.tld/db'; // 모듈 로드용 가짜 주소 (접속하지 않음)
  const { buildSectorMap, codeLookup } = await import('../api/_perfhandler.js');
  const html = 'x{"ticker":"999991 KS Equity","name":"TIGER 반도체TOP10레버리지","en":"t","sec1":"반도체","sec2":""}y';
  const m = buildSectorMap(html);
  assert.equal(codeLookup(m)('TIGER 반도체TOP10레버리지'), '999991');
  assert.equal(codeLookup(null)('x'), null);
});

test('공개 사유: 금액·수량·단가·연락처는 가림, 일반 문장과 %는 유지', async () => {
  const { safeReason } = await import('../api/_perf.js');
  assert.equal(safeReason('반등 구간 일부 차익 300만원'), '반등 구간 일부 차익 [비공개]');
  assert.equal(safeReason('100주 @$12.5 추가, 2억 원 한도'), '[비공개] @[비공개] 추가, [비공개] 한도');
  assert.equal(safeReason('문의 010-1234-5678 a@b.com'), '문의 [비공개]');
  assert.equal(safeReason('목표가 도달 · 비중 30% 축소, 3분기 실적 개선'), '목표가 도달 · 비중 30% 축소, 3분기 실적 개선');
  assert.equal(safeReason('주가 반등 기대'), '주가 반등 기대');
});

test('매매 단위 가중치(%)로 기간별 실현 매매 수익률 재계산 가능, 금액은 없음', () => {
  const P = [
    post(1, '매수 가상전자 10주 @1000', '[통화] KRW\n[사유] 1,000만원 투입\n---\n[원문] x', '2026-10-01T01:00:00Z'),
    post(2, '매도 가상전자 10주 @1100', '[통화] KRW\n---\n[원문] x', '2026-10-05T01:00:00Z'),
    post(3, '매수 가상화학 30주 @1000', '[통화] KRW\n---\n[원문] x', '2026-11-01T01:00:00Z'),
    post(4, '매도 가상화학 30주 @900', '[통화] KRW\n---\n[원문] x', '2026-11-05T01:00:00Z'),
  ];
  const r = computePerformance(P, fx);
  const [nov, oct] = r.rounds;
  assert.deepEqual([oct.costSharePct, oct.pnlSharePct, nov.costSharePct, nov.pnlSharePct], [25, 2.5, 75, -7.5]);
  const all = (oct.pnlSharePct + nov.pnlSharePct) / (oct.costSharePct + nov.costSharePct) * 100;
  assert.equal(Math.round(all * 100) / 100, r.summary.cumulativeReturnPct); // −5%
  assert.equal(oct.pnlSharePct / oct.costSharePct * 100, 10); // 10월만 고르면 +10%
  const json = JSON.stringify(r);
  assert.doesNotMatch(json, /_costW|_pnlW|1,000만원/);
  assert.match(json, /\[비공개\] 투입/);
});

test('시장 시세 연결 규칙: 같음만 인정, 갱신 시점', async () => {
  const { matchUniverse, refreshDue } = await import('../api/_market.js');
  const lists = { US: [{ id: 1, symbol: 'PANW', name: 'Palo Alto Networks' }, { id: 2, symbol: 'SOXS', name: 'Direxion Bear' }], KR: [{ id: 3, symbol: '999991', name: 'TIGER 반도체TOP10레버리지' }] };
  assert.equal(matchUniverse({ name: 'PANW', market: 'US' }, lists).id, 1);
  assert.equal(matchUniverse({ name: 'SOXL', market: 'US' }, lists), null);
  assert.equal(matchUniverse({ name: 'tiger 반도체 레버리지', market: 'KR' }, lists), null); // TOP10 빠진 이름은 다른 종목일 수 있어 연결 안 함
  assert.equal(matchUniverse({ name: 'TIGER 반도체TOP10레버리지', market: 'KR' }, lists).id, 3);
  assert.equal(matchUniverse({ name: 'x', code: '999991', market: 'KR' }, lists).id, 3);
  const at = (s) => new Date(s); // 함수는 KST를 UTC 칸에 담은 시각을 받는다
  assert.equal(refreshDue('2026-12-30', at('2026-12-31T10:00:00Z')), false); // 장 마감 전: 어제 기준이면 충분
  assert.equal(refreshDue('2026-12-30', at('2026-12-31T17:00:00Z')), true);  // 16:30 이후 첫 조회에 갱신
  assert.equal(refreshDue('2026-12-31', at('2026-12-31T20:00:00Z')), false);
  assert.equal(refreshDue(null), true);
});

test('Portfolio 실현 누적선: 매도 단계 가중치 합 = 매매 단위 가중치, 분할 매도 포함, 원 금액 없음', () => {
  const P = [
    post(1, '매수 가상전자 10주 @1000', '[통화] KRW\n---\n[원문] x', '2026-10-01T01:00:00Z'),
    post(2, '매도 가상전자 4주 @1200', '[통화] KRW\n---\n[원문] x', '2026-10-03T01:00:00Z'),
    post(3, '매도 가상전자 6주 @900', '[통화] KRW\n---\n[원문] x', '2026-10-06T01:00:00Z'),
    post(4, '매수 가상화학 30주 @1000', '[통화] KRW\n---\n[원문] x', '2026-11-01T01:00:00Z'),
    post(5, '매도 가상화학 10주 @1100', '[통화] KRW\n---\n[원문] x', '2026-11-05T01:00:00Z'),
  ];
  const r = computePerformance(P, fx);
  const done = r.rounds[0], hold = r.open[0];
  const sells = done.steps.filter((s) => s.type === 'sell');
  assert.deepEqual(sells.map((s) => [s.costSharePct, s.pnlSharePct]), [[20, 4], [30, -3]]); // 전체 실현 원가 20,000 기준
  assert.equal(sells.reduce((a, s) => a + s.costSharePct, 0), done.costSharePct);
  assert.equal(sells.reduce((a, s) => a + s.pnlSharePct, 0), done.pnlSharePct);
  const hs = hold.steps.find((s) => s.type === 'sell'); // 보유 중 부분 매도도 같은 기준
  assert.deepEqual([hs.costSharePct, hs.pnlSharePct], [50, 5]);
  const json = JSON.stringify(r);
  assert.doesNotMatch(json, /"_cw"|"_pw"/);
});
