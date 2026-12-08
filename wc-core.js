// 비중콜(Weight Call) 공통 로직 — 브라우저(Mini App·콜 탭)와 서버(api/_wc.js)가 같이 쓴다.
// 순수 함수만 둔다. DB·텔레그램·가격 조회는 서버 쪽에서 처리.

export const SECTOR = '건설/부동산';
export const UNIVERSE_VERSION = 1;
// 초기 커버리지 6종목 (2026-12-08 인수인계 확정 후보). 코드는 ATLAS 종목표와 대조 완료.
export const UNIVERSE = [
  { code: '028050', name: '삼성E&A' },
  { code: '000720', name: '현대건설' },
  { code: '375500', name: 'DL이앤씨' },
  { code: '047040', name: '대우건설' },
  { code: '006360', name: 'GS건설' },
  { code: '294870', name: 'IPARK현대산업개발' },
];
export const VIEWS = ['OW', 'Neutral', 'UW'];
// BM 대비 판정에서 N으로 볼 허용 폭(%p). 0이면 정확히 같을 때만 N.
// 6종목 동일가중(16.666…%)은 정수 비중과 정확히 같을 수 없으므로, 폭은 사용자 결정 사항.
export const N_BAND = 0;

export const bmWeights = (universe = UNIVERSE) => Object.fromEntries(universe.map((s) => [s.code, 100 / universe.length]));
export const fmt1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const signedP = (v, d = 1) => {
  const r = Math.round(v * 10 ** d) / 10 ** d;
  return `${r > 0 ? '+' : r < 0 ? '−' : '±'}${Math.abs(r).toFixed(d)}%p`;
};

export function stanceVsBm(w, bm, band = N_BAND) {
  const diff = w - bm;
  if (Math.abs(diff) <= band + 1e-9) return { stance: 'N', diff };
  return { stance: diff > 0 ? 'OW' : 'UW', diff };
}

// 입력 검증. prev가 null이면 최초 설정(이전 비중 미설정).
export function validateCall(input, prev, universe = UNIVERSE) {
  const errors = [];
  const codes = universe.map((s) => s.code);
  const target = input && input.target ? input.target : {};
  if (!VIEWS.includes(input && input.sectorView)) errors.push('Sector View를 선택하세요');
  if (!codes.includes(input && input.topPick)) errors.push('Top Pick을 선택하세요');
  let sum = 0;
  for (const c of codes) {
    const w = target[c];
    if (!Number.isInteger(w) || w < 0 || w > 100) { errors.push(`${nameOf(c, universe)} 비중은 0~100 정수여야 합니다`); continue; }
    sum += w;
  }
  if (Object.keys(target).some((c) => !codes.includes(c))) errors.push('커버리지 밖 종목이 포함됐습니다');
  if (sum !== 100) errors.push(`비중 합계가 ${sum}%입니다. 정확히 100%여야 합니다`);
  const changed = changedCodes(target, prev, universe);
  if (prev) {
    for (const c of changed) {
      const r = input.reasons && typeof input.reasons[c] === 'string' ? input.reasons[c].trim() : '';
      if (!r) errors.push(`${nameOf(c, universe)} 변경 근거를 입력하세요`);
    }
  }
  const comment = input && typeof input.comment === 'string' ? input.comment.trim() : '';
  if (comment.length > 2000) errors.push('업종 코멘트는 2,000자 이하');
  for (const c of codes) {
    const r = input && input.reasons && input.reasons[c];
    if (typeof r === 'string' && r.length > 500) errors.push(`${nameOf(c, universe)} 근거는 500자 이하`);
  }
  return { ok: errors.length === 0, errors, sum, changed };
}

export function nameOf(code, universe = UNIVERSE) {
  const s = universe.find((x) => x.code === code);
  return s ? s.name : code;
}

export function changedCodes(target, prev, universe = UNIVERSE) {
  if (!prev) return [];
  return universe.map((s) => s.code).filter((c) => (target[c] ?? 0) !== (prev.target[c] ?? 0));
}

// 발송 문구. now는 표시용 날짜(KST 문자열).
export function buildCallText(input, prev, opts = {}) {
  const universe = opts.universe || UNIVERSE;
  const bm = bmWeights(universe);
  const target = input.target;
  const lines = [];
  lines.push(`[${SECTOR} Portfolio Update]${opts.dateLabel ? ' ' + opts.dateLabel : ''}`);
  lines.push(`Sector View: ${input.sectorView}`);
  lines.push(`Top Pick: ${nameOf(input.topPick, universe)}`);
  lines.push(`BM: 커버리지 동일가중 (${universe.length}종목 각 ${fmt1(100 / universe.length)}%) · 비교지수 KOSPI`);
  lines.push('');
  lines.push('[비중 변경]');
  if (!prev) {
    lines.push('최초 비중 설정 (이전 승인 비중 없음)');
  } else {
    const changed = changedCodes(target, prev, universe);
    if (!changed.length) lines.push('변경 없음 · 기존 비중 유지');
    for (const c of changed) {
      const a = prev.target[c] ?? 0, b = target[c];
      lines.push(`- ${nameOf(c, universe)} ${a}% → ${b}% (${signedP(b - a, 0)})`);
      lines.push(`  근거: ${String(input.reasons[c]).trim()}`);
    }
    if (prev.sectorView !== input.sectorView) lines.push(`- Sector View ${prev.sectorView} → ${input.sectorView}`);
    if (prev.topPick !== input.topPick) lines.push(`- Top Pick ${nameOf(prev.topPick, universe)} → ${nameOf(input.topPick, universe)}`);
  }
  lines.push('');
  lines.push('[종목별 비중] 목표 · BM 대비');
  const rows = universe.map((s, i) => ({ ...s, i, w: target[s.code] }))
    .sort((a, b) => b.w - a.w || a.i - b.i);
  rows.forEach((r, k) => {
    const { stance, diff } = stanceVsBm(r.w, bm[r.code]);
    lines.push(`${k + 1}. ${r.name}${r.code === input.topPick ? ' ★' : ''} ${r.w}% · ${stance} (${signedP(diff)})`);
  });
  const comment = typeof input.comment === 'string' ? input.comment.trim() : '';
  if (comment) { lines.push(''); lines.push('[Sector Comment]'); lines.push(comment); }
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────
// 성과 엔진 (가격수익률, 배당·거래비용 미반영 — 2026-12-08 권장 단순안, 사용자 확정 전)
//   calls: [{ id, approvedAt(ISO), target{code:w} }]  (승인 순)
//   px: { code: [{d:'YYYYMMDD', o, c}] }   index: [{d, o?, c}]
//   유효시점: 승인 시각 이후 첫 거래일 시가 (09:00 KST 이전 승인은 당일 시가)
//   전략: 유효일 시가에 목표비중으로 리밸런싱, 다음 콜까지 수량 고정
//   커버리지 BM: 같은 날 동일가중으로 재설정
//   KOSPI: 유효일 시가가 있으면 시가, 없으면 전일 종가 기준(플래그 표시)
// 누락 가격은 보간하지 않는다. 리밸런싱일 시가 누락 → 그 콜부터 미산출. 종가 누락일 → 그날 점 생략.
// ─────────────────────────────────────────────────────────────
const kstYmd = (iso) => {
  const d = new Date(new Date(iso).getTime() + 9 * 3600e3);
  return { ymd: d.toISOString().slice(0, 10).replace(/-/g, ''), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
};

export function effectiveDay(approvedAt, days) {
  const { ymd, min } = kstYmd(approvedAt);
  return days.find((d) => d > ymd || (d === ymd && min < 9 * 60)) || null;
}

export function computeWeightPerf(calls, px, index, opts = {}) {
  const universe = opts.universe || UNIVERSE;
  const codes = universe.map((s) => s.code);
  const out = { status: 'ok', points: [], notes: [], effective: [] };
  if (!calls || !calls.length) return { ...out, status: 'no_calls' };
  const pmap = {};
  for (const c of codes) pmap[c] = new Map((px[c] || []).map((r) => [r.d, r]));
  const imap = new Map((index || []).map((r) => [r.d, r]));
  const days = [...new Set(codes.flatMap((c) => (px[c] || []).map((r) => r.d)))].sort();
  if (!days.length) return { ...out, status: 'no_prices' };

  const eff = calls.map((k) => ({ call: k, day: effectiveDay(k.approvedAt, days) }));
  out.effective = eff.map((e) => ({ id: e.call.id, day: e.day }));
  const first = eff.find((e) => e.day);
  if (!first) return { ...out, status: 'pending' }; // 아직 유효일 도래 전

  let nav = { s: 100, b: 100, k: 100 };
  let shares = null, bmShares = null, kBase = null, kNavBase = 100;
  let callIdx = eff.indexOf(first);
  const idxDays = (index || []).map((r) => r.d).sort();
  const prevClose = (d) => { const pd = idxDays.filter((x) => x < d).pop(); return pd ? imap.get(pd) : null; };

  for (const d of days) {
    if (d < first.day) continue;
    // 오늘 유효해지는 콜(같은 날 여러 콜이면 마지막 것)
    let todays = null;
    for (let i = callIdx; i < eff.length; i++) if (eff[i].day === d) { todays = eff[i]; callIdx = i + 1; }
    if (todays) {
      const opens = {};
      for (const c of codes) { const r = pmap[c].get(d); if (!r || !(r.o > 0)) { out.status = 'partial'; out.notes.push(`${d} ${nameOf(c, universe)} 시가 없음 → 콜 #${todays.call.id}부터 미산출`); return out; } opens[c] = r.o; }
      // 리밸런싱 직전 가치(시가 평가)
      if (shares) { nav.s = codes.reduce((a, c) => a + shares[c] * opens[c], 0); nav.b = codes.reduce((a, c) => a + bmShares[c] * opens[c], 0); }
      shares = {}; bmShares = {};
      for (const c of codes) { shares[c] = (nav.s * (todays.call.target[c] || 0) / 100) / opens[c]; bmShares[c] = (nav.b / codes.length) / opens[c]; }
      if (kBase === null) {
        const io = imap.get(d);
        if (io && io.o > 0) kBase = io.o;
        else { const pc = prevClose(d); if (pc && pc.c > 0) { kBase = pc.c; out.notes.push('KOSPI 기준: 유효일 시가 미보유 → 전일 종가'); } }
      }
    }
    const closes = {};
    let missing = false;
    for (const c of codes) { const r = pmap[c].get(d); if (!r || !(r.c > 0)) { missing = true; break; } closes[c] = r.c; }
    if (missing) { out.notes.push(`${d} 종가 누락 → 점 생략`); continue; }
    const s = codes.reduce((a, c) => a + shares[c] * closes[c], 0);
    const b = codes.reduce((a, c) => a + bmShares[c] * closes[c], 0);
    const ir = imap.get(d);
    const k = kBase && ir && ir.c > 0 ? kNavBase * ir.c / kBase : null;
    const w = {}; for (const c of codes) w[c] = (shares[c] * closes[c]) / s * 100;
    out.points.push({ d, s, b, k, w });
  }
  if (out.status === 'ok' && out.points.length === 0) out.status = 'pending';
  return out;
}

// 기간 수익률 (복리, %) 과 차이(%p) — points는 computeWeightPerf 결과
export function periodStats(points, fromYmd) {
  const ps = points.filter((p) => p.d >= fromYmd);
  if (ps.length < 1) return null;
  const base = points[points.indexOf(ps[0]) - 1] || null; // 직전 종가 기준, 없으면 시작점(=100)
  const b0 = base || { s: 100, b: 100, k: points[0].k === null ? null : 100 };
  const last = ps[ps.length - 1];
  const r = (a, z) => (a == null || z == null ? null : (z / a - 1) * 100);
  const s = r(b0.s, last.s), b = r(b0.b, last.b), k = r(b0.k, last.k);
  return { from: (base || ps[0]).d, to: last.d, s, b, k, sb: s - b, bk: k == null ? null : b - k, sk: k == null ? null : s - k };
}
