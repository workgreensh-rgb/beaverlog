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
