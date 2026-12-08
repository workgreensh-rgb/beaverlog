import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UNIVERSE, validateCall, buildCallText, stanceVsBm, bmWeights, computeWeightPerf, effectiveDay, periodStats } from '../wc-core.js';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@localhost/db'; // 연결하지 않는 더미
const { verifyInitData } = await import('../api/_wc.js');

const C = UNIVERSE.map((s) => s.code); // 028050 000720 375500 047040 006360 294870
const T = (arr) => Object.fromEntries(C.map((c, i) => [c, arr[i]]));
const prev = { id: 1, sectorView: 'OW', topPick: C[0], target: T([30, 25, 15, 10, 10, 10]) };

test('합계 100%가 아니면 차단 (95/105), 범위 0~100, 정수만', () => {
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: T([30, 25, 15, 10, 10, 5]), reasons: { [C[5]]: 'x' } }, prev).ok, false);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: T([35, 25, 15, 10, 10, 10]), reasons: { [C[0]]: 'x' } }, prev).ok, false);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: T([100, 0, 0, 0, 0, 0]), reasons: Object.fromEntries(C.map((c) => [c, 'r'])) }, prev).ok, true);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: T([-5, 30, 20, 25, 15, 15]), reasons: Object.fromEntries(C.map((c) => [c, 'r'])) }, prev).ok, false);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: T([30.5, 24.5, 15, 10, 10, 10]), reasons: { [C[0]]: 'a', [C[1]]: 'b' } }, prev).ok, false);
});

test('변경 종목 근거 필수, 무변경 콜 허용, Sector View·Top Pick 필수', () => {
  const t = T([35, 20, 15, 10, 10, 10]);
  const miss = validateCall({ sectorView: 'OW', topPick: C[0], target: t, reasons: { [C[0]]: '수주' } }, prev);
  assert.equal(miss.ok, false);
  assert.match(miss.errors.join(), /현대건설 변경 근거/);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: t, reasons: { [C[0]]: '수주', [C[1]]: '원전 지연' } }, prev).ok, true);
  assert.equal(validateCall({ sectorView: 'OW', topPick: C[0], target: prev.target, reasons: {} }, prev).ok, true);
  assert.equal(validateCall({ sectorView: null, topPick: C[0], target: prev.target }, prev).ok, false);
  assert.equal(validateCall({ sectorView: 'OW', topPick: '999999', target: prev.target }, prev).ok, false);
});

test('최초 콜은 근거 없이 가능', () => {
  assert.equal(validateCall({ sectorView: 'Neutral', topPick: C[1], target: T([20, 20, 20, 20, 10, 10]) }, null).ok, true);
});

test('BM은 정확히 100/6, OW/UW 판정과 %p 차이', () => {
  const bm = bmWeights();
  assert.equal(bm[C[0]], 100 / 6);
  assert.deepEqual(stanceVsBm(30, 100 / 6).stance, 'OW');
  assert.deepEqual(stanceVsBm(10, 100 / 6).stance, 'UW');
  assert.deepEqual(stanceVsBm(100 / 6, 100 / 6).stance, 'N');
  assert.equal(stanceVsBm(30, 100 / 6, 15).stance, 'N'); // 폭 설정 시 N
});

test('발송 문구: 비중 변경(이전 대비)과 BM 대비 차이를 분리, 목표비중 내림차순', () => {
  const input = { sectorView: 'Neutral', topPick: C[1], target: T([25, 30, 15, 10, 10, 10]), reasons: { [C[0]]: '마진 하향', [C[1]]: '원전 수주' }, comment: '금리 부담' };
  const text = buildCallText(input, prev);
  assert.match(text, /\[건설\/부동산 Portfolio Update\]/);
  assert.match(text, /- 삼성E&A 30% → 25% \(−5%p\)\n  근거: 마진 하향/);
  assert.match(text, /- 현대건설 25% → 30% \(\+5%p\)/);
  assert.match(text, /Sector View OW → Neutral/);
  assert.match(text, /Top Pick 삼성E&A → 현대건설/);
  assert.match(text, /1\. 현대건설 ★ 30% · OW \(\+13\.3%p\)/);
  assert.match(text, /2\. 삼성E&A 25% · OW \(\+8\.3%p\)/);
  assert.match(text, /대우건설 10% · UW \(−6\.7%p\)/);
  assert.match(text, /\[Sector Comment\]\n금리 부담/);
  const same = buildCallText({ sectorView: 'OW', topPick: C[0], target: prev.target, reasons: {} }, prev);
  assert.match(same, /변경 없음 · 기존 비중 유지/);
  assert.doesNotMatch(same, /Sector Comment/);
});

// ── initData 서명 검증 ──
function signed(token, fields) {
  const p = new URLSearchParams(fields);
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
  return p.toString();
}
test('initData: 올바른 서명 통과, 위조·만료·다른 봇 토큰 차단', () => {
  const now = 1_800_000_000;
  const good = signed('123:ABC', { auth_date: String(now - 60), query_id: 'q', user: JSON.stringify({ id: 42, first_name: 'a' }) });
  const ok = verifyInitData(good, '123:ABC', 3600, now);
  assert.equal(ok.ok, true); assert.equal(ok.user.id, 42);
  assert.equal(verifyInitData(good, '999:XYZ', 3600, now).ok, false);
  assert.equal(verifyInitData(good.replace('%22id%22%3A42', '%22id%22%3A43'), '123:ABC', 3600, now).ok, false);
  assert.equal(verifyInitData(good, '123:ABC', 30, now).ok, false); // 만료
  assert.equal(verifyInitData('', '123:ABC', 3600, now).ok, false);
  assert.equal(verifyInitData('user=%7B%7D&auth_date=1&hash=zz', '123:ABC', 3600, now).ok, false);
});

// ── 성과 엔진 (합성 가격) ──
const day = (d, o, c) => ({ d, o, c });
function px(rows) { // rows: [[d, [o,c]x6]]
  const out = Object.fromEntries(C.map((c) => [c, []]));
  for (const [d, oc] of rows) C.forEach((c, i) => { if (oc[i]) out[c].push(day(d, oc[i][0], oc[i][1])); });
  return out;
}
test('유효일: 승인 후 첫 거래일 시가 (09:00 KST 이전 승인은 당일)', () => {
  const days = ['20261207', '20261208', '20261209'];
  assert.equal(effectiveDay('2026-12-08T01:30:00Z', days), '20261209'); // 10:30 KST → 다음날
  assert.equal(effectiveDay('2026-12-07T23:30:00Z', days), '20261208'); // 08:30 KST → 당일
  assert.equal(effectiveDay('2026-12-06T03:00:00Z', days), '20261207'); // 일요일 → 월요일
  assert.equal(effectiveDay('2026-12-09T05:00:00Z', days), null);
});

test('리밸런싱·자연 비중 변동·복리·BM 동일가중 검산', () => {
  const flat = [100, 100];
  const P = px([
    ['20261201', [[100, 110], [100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]],
    ['20261202', [[110, 121], [100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]],
    ['20261203', [[121, 121], [100, 90], [100, 100], [100, 100], [100, 100], [100, 100]]],
  ]);
  const idx = [{ d: '20261130', c: 2000 }, { d: '20261201', o: 2000, c: 2020 }, { d: '20261202', c: 2040 }, { d: '20261203', c: 2000 }];
  const calls = [
    { id: 1, approvedAt: '2026-11-30T23:00:00Z', target: T([50, 50, 0, 0, 0, 0]) },          // 12/1 시가 유효
    { id: 2, approvedAt: '2026-12-02T07:00:00Z', target: T([0, 100, 0, 0, 0, 0]) },          // 12/3 시가 유효
  ];
  const r = computeWeightPerf(calls, P, idx);
  assert.equal(r.status, 'ok');
  const [p1, p2, p3] = r.points;
  // 12/1: 50%×1.10 + 50%×1.00 = 105
  assert.ok(Math.abs(p1.s - 105) < 1e-9);
  // 12/2: 50×1.21 + 50 = 110.5, 자연 비중 = 60.5/110.5
  assert.ok(Math.abs(p2.s - 110.5) < 1e-9);
  assert.ok(Math.abs(p2.w[C[0]] - 60.5 / 110.5 * 100) < 1e-9);
  // 12/3 시가(121, 100)에 110.5 전액 현대건설 → 종가 90 → 99.45
  assert.ok(Math.abs(p3.s - 99.45) < 1e-9);
  // BM: 12/1 = (110+500)/6 ... 동일가중 6종목 100/6씩
  assert.ok(Math.abs(p1.b - (100 / 6) * (1.1 + 5)) < 1e-9);
  // KOSPI: 12/1 시가 2000 기준
  assert.ok(Math.abs(p1.k - 101) < 1e-9);
  assert.ok(Math.abs(p3.k - 100) < 1e-9);
  const st = periodStats(r.points, '00000000');
  assert.ok(Math.abs(st.s - (-0.55)) < 1e-9);
  assert.ok(Math.abs(st.sk - (-0.55)) < 1e-9);
});

test('결측: 리밸런싱 시가 누락은 미산출, 종가 누락일은 보간 없이 생략, KOSPI 시가 없으면 전일 종가', () => {
  const P = px([
    ['20261201', [[100, 100], [100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]],
    ['20261202', [[100, 100], [100, 100], [100, 100], [100, 100], [100, 100], null]],
    ['20261203', [[100, 105], [100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]],
  ]);
  const calls = [{ id: 1, approvedAt: '2026-11-30T23:00:00Z', target: T([50, 50, 0, 0, 0, 0]) }];
  const r = computeWeightPerf(calls, P, [{ d: '20261130', c: 1000 }, { d: '20261201', c: 1010 }]);
  assert.equal(r.points.length, 2);
  assert.ok(r.notes.some((n) => /20261202 종가 누락/.test(n)));
  assert.ok(r.notes.some((n) => /전일 종가/.test(n)));
  assert.ok(Math.abs(r.points[0].k - 101) < 1e-9);
  const miss = px([['20261201', [[100, 100], null, [100, 100], [100, 100], [100, 100], [100, 100]]]]);
  const r2 = computeWeightPerf(calls, miss, []);
  assert.equal(r2.status, 'partial');
  assert.equal(r2.points.length, 0);
  assert.equal(computeWeightPerf([], P, []).status, 'no_calls');
  assert.equal(computeWeightPerf([{ id: 9, approvedAt: '2026-12-05T00:00:00Z', target: T([50, 50, 0, 0, 0, 0]) }], P, []).status, 'pending');
});

// ═════ 4종 통합 (2026-12-08) ═════
import { toggleTag, tagSummary, validateIdea, buildIdeaText, targetReturn, directionalPerf, pairPerf, trackStats, THEME_TAG } from '../wc-core.js';
const { parseAtlasMaster, searchMaster } = await import('../api/_wc.js');

test('유형 선택: 즉시 반영, 최대 3개, 첫 선택 대표, 대표 해제 시 다음으로, 테마 해제 시 세부 테마 제거', () => {
  let s = { tags: [], theme: '' };
  s = toggleTag(s, 'mkt_theme'); s.theme = '보안';
  s = toggleTag(s, 'fund_order'); s = toggleTag(s, 'val_under');
  assert.deepEqual(s.tags, ['mkt_theme', 'fund_order', 'val_under']); assert.equal(s.primary, 'mkt_theme');
  const full = toggleTag(s, 'ev_etc'); assert.equal(full.blocked, true); assert.equal(full.tags.length, 3);
  assert.match(tagSummary(s), /^테마\(보안\) 외 2 · 3\/3$/);
  s = toggleTag(s, 'mkt_theme');
  assert.equal(s.primary, 'fund_order'); assert.equal(s.theme, '');
  assert.equal(toggleTag(s, 'nope').tags.length, 2);
});

const SEC = { code: '263860', name: '지니언스', market: 'KR', exchange: 'KRX', currency: 'KRW' };
const alpha = { delivery: 'private', security: SEC, direction: 'LONG', tags: ['fund_order'], theme: '', horizon: '3M', conviction: 'High', thesis: '보안 투자 확대', ref: null, target: null };
test('종목콜 검증: 필수·목표가는 기준가 필요·수동 가격은 출처/시점·WATCH 목표가 금지', () => {
  assert.equal(validateIdea('alpha', alpha).ok, true);
  assert.equal(validateIdea('alpha', { ...alpha, thesis: ' ' }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, tags: [] }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, tags: ['a', 'b', 'c', 'd'] }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, theme: 'x' }).ok, false); // 테마 미선택인데 세부 테마
  assert.equal(validateIdea('alpha', { ...alpha, target: 30000 }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, ref: { price: 20000, mode: 'manual', asOf: '', source: '' } }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, ref: { price: 20000, mode: 'manual', asOf: '12/7', source: 'KRX' }, target: 26000 }).ok, true);
  assert.equal(validateIdea('alpha', { ...alpha, ref: { price: -1, mode: 'auto' } }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, direction: 'WATCH', ref: { price: 1, mode: 'auto' }, target: 2 }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, security: null }).ok, false);
  assert.equal(validateIdea('alpha', { ...alpha, delivery: 'x' }).ok, false);
});
test('목표 수익률: LONG=(목표/기준−1), SHORT 부호 반전, WATCH 미산출', () => {
  assert.equal(targetReturn('LONG', 20000, 26000).toFixed(2), '30.00');
  assert.equal(targetReturn('SHORT', 450, 400).toFixed(2), '11.11');
  assert.equal(targetReturn('WATCH', 1, 2), null);
});
test('롱숏콜: 동일 종목 차단 / 주가콜: 사실·판단·대응 필수', () => {
  const pair = { delivery: 'private', long: SEC, short: { ...SEC, code: '000720', name: '현대건설' }, tags: ['fund_order'], horizon: '6M', conviction: 'Low', thesis: 'x' };
  assert.equal(validateIdea('pair', pair).ok, true);
  assert.match(validateIdea('pair', { ...pair, short: SEC }).errors.join(), /같은 종목/);
  const price = { delivery: 'manager', security: SEC, changePct: -6.5, relPct: '', changeMode: 'manual', facts: '공시', judgment: '과매도', response: '관찰' };
  assert.equal(validateIdea('price', price).ok, true);
  assert.equal(validateIdea('price', { ...price, response: 'LONG' }).ok, false);
  assert.equal(validateIdea('price', { ...price, facts: '' }).ok, false);
  const t = buildIdeaText('price', price);
  assert.match(t, /등락률 −6\.50% \(직접 입력\)/); assert.match(t, /대응: 관찰/);
  const ta = buildIdeaText('alpha', { ...alpha, tags: ['mkt_theme', 'fund_order'], theme: '보안' });
  assert.match(ta, /LONG \| 지니언스 \(263860 · KRX · KRW\)/); assert.match(ta, /테마\(보안\)\[대표\] · 수주·신규사업/);
});

const S = (rows) => rows.map(([d, o, c]) => ({ d, o, c }));
test('방향성 성과: 첫 거래일 시가 P0, n거래일 종가, SHORT 부호 반전, 미도달은 null', () => {
  const s = S([['20261208', 100, 101], ['20261209', 102, 104], ['20261210', 104, 110]]);
  const L = directionalPerf({ confirmedAt: '2026-12-08T03:00:00Z', direction: 'LONG' }, s, [1, 2, 5]); // 12:00 KST → 12/9 시가 102
  assert.equal(L.day, '20261209'); assert.equal(L.p0, 102);
  assert.ok(Math.abs(L.points[1] - (104 / 102 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(L.points[2] - (110 / 102 - 1) * 100) < 1e-9);
  assert.equal(L.points[5], null);
  const Sh = directionalPerf({ confirmedAt: '2026-12-08T03:00:00Z', direction: 'SHORT' }, s, [2]);
  assert.ok(Math.abs(Sh.points[2] + (110 / 102 - 1) * 100) < 1e-9);
  assert.equal(directionalPerf({ confirmedAt: '2026-12-11T00:00:00Z', direction: 'LONG' }, s).status, 'pending');
  assert.equal(directionalPerf({ confirmedAt: 'x', direction: 'LONG' }, []).status, 'no_prices');
});
test('롱숏 성과: 스프레드(%p)와 50/50 모의, 통화 다르면 미산출, 공통 거래일만', () => {
  const l = S([['20261208', 100, 100], ['20261209', 100, 110]]), sh = S([['20261208', 50, 50], ['20261209', 50, 45]]);
  const r = pairPerf({ confirmedAt: '2026-12-07T23:00:00Z', long: { currency: 'KRW' }, short: { currency: 'KRW' } }, l, sh, [2]);
  assert.ok(Math.abs(r.points[2].spread - 20) < 1e-9); assert.ok(Math.abs(r.points[2].sim - 10) < 1e-9);
  assert.equal(pairPerf({ confirmedAt: 'x', long: { currency: 'KRW' }, short: { currency: 'USD' } }, l, sh).status, 'cross_ccy');
});
test('통계: 적중률 분모 평가 완료만, 손익비 = 평균이익/|평균손실|, 0·분모 없음 처리', () => {
  const s = trackStats([{ evaluated: true, ret: 10 }, { evaluated: true, ret: -5 }, { evaluated: true, ret: 0 }, { evaluated: false, ret: 99 }]);
  assert.equal(s.n, 3); assert.equal(s.wins, 1); assert.equal(s.flat, 1);
  assert.ok(Math.abs(s.hitRate - 100 / 3) < 1e-9); assert.equal(s.payoff, 2); assert.equal(s.small, true);
  const e = trackStats([]); assert.equal(e.hitRate, null); assert.equal(e.payoff, null);
  assert.equal(trackStats([{ evaluated: true, ret: 3 }]).payoff, null);
});
test('ATLAS 종목표 파싱·검색: 시장·통화 판정, 중복 제거, 코드/이름/영문 검색', () => {
  const html = ['{"ticker":"263860 KS Equity","name":"지니언스","en":"Genians","theme":"AI","sec1":"AI S/W","sec2":"보안"}',
    '{"ticker":"263860 KS Equity","name":"지니언스","en":"Genians","theme":"AI","sec1":"보안","sec2":""}',
    '{"ticker":"PANW","name":"PANW","en":"PANW","theme":"AI","sec1":"AI 하드웨어","sec2":""}',
    '{"ticker":"2330 TT Equity","name":"TSMC","en":"TSMC","theme":"AI","sec1":"파운드리","sec2":""}'].join(',');
  const m = parseAtlasMaster(html);
  assert.equal(m.length, 3);
  assert.deepEqual(m.find((x) => x.code === '263860'), { code: '263860', name: '지니언스', en: 'Genians', market: 'KR', currency: 'KRW', exchange: 'KRX', sector: 'AI S/W' });
  assert.equal(m.find((x) => x.code === 'PANW').market, 'US'); assert.equal(m.find((x) => x.code === 'PANW').exchange, '미확인');
  assert.equal(searchMaster(m, '지니')[0].code, '263860'); assert.equal(searchMaster(m, 'genians')[0].code, '263860');
  assert.equal(searchMaster(m, 'panw')[0].code, 'PANW'); assert.equal(searchMaster(m, '2330')[0].market, 'TW'); assert.equal(searchMaster(m, 'zzz').length, 0);
});
