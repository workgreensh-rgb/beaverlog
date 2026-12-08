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

// ═════════════════════════════════════════════════════════════
// 종목콜(Alpha) · 롱숏콜(Pair) · 주가콜(Price) — 2026-12-08 4종 통합 인수인계
// ═════════════════════════════════════════════════════════════
export const IDEA_KINDS = { alpha: '종목콜', pair: '롱숏콜', price: '주가콜' };
export const IDEA_EN = { alpha: 'Alpha Call', pair: 'Pair Call', price: 'Price Call' };
export const DIRS = ['LONG', 'SHORT', 'WATCH'];
export const HORIZONS = { '1M': 21, '3M': 63, '6M': 126, '12M': 252 }; // 기간 → 거래일 (제안 매핑, 사용자 확정 전)
export const CONVICTIONS = ['High', 'Medium', 'Low'];
export const RESPONSES = ['긍정', '관찰', '주의'];
export const CHECKPOINTS = [5, 20, 60];
export const MAX_TAGS = 3;

// 투자 아이디어 유형 — 안정적인 태그 ID (화면 문구가 바뀌어도 ID 유지)
export const TAG_GROUPS = [
  { id: 'fund', label: '펀더멘털', tags: [['fund_est', '실적 추정치'], ['fund_order', '수주·신규사업'], ['fund_growth', '구조적 성장'], ['fund_turn', '턴어라운드']] },
  { id: 'val', label: '밸류에이션', tags: [['val_under', '저평가 해소'], ['val_over', '고평가 해소'], ['val_rerate', '리레이팅']] },
  { id: 'mkt', label: '시장·수급', tags: [['mkt_theme', '테마'], ['mkt_rotation', '순환매'], ['mkt_flow', '수급·모멘텀'], ['mkt_extreme', '낙폭과대·과열']] },
  { id: 'event', label: '이벤트·매크로', tags: [['ev_policy', '정책·규제'], ['ev_corp', '기업 이벤트'], ['ev_macro', '경기·금리·환율'], ['ev_etc', '기타']] },
];
export const THEME_TAG = 'mkt_theme';
export const TAG_LABEL = Object.fromEntries(TAG_GROUPS.flatMap((g) => g.tags.map(([id, l]) => [id, l])));
export const TAG_GROUP = Object.fromEntries(TAG_GROUPS.flatMap((g) => g.tags.map(([id]) => [id, g.id])));

// 태그 선택 상태 변경(순수 함수): 체크 즉시 반영, 최대 3개, 첫 선택 = 대표, 테마 해제 시 세부 테마 제거
export function toggleTag(sel, id) {
  const tags = [...(sel.tags || [])];
  let theme = sel.theme || '';
  const i = tags.indexOf(id);
  if (i >= 0) { tags.splice(i, 1); if (id === THEME_TAG) theme = ''; }
  else { if (tags.length >= MAX_TAGS || !TAG_LABEL[id]) return { tags, theme, primary: tags[0] || null, blocked: tags.length >= MAX_TAGS }; tags.push(id); }
  return { tags, theme, primary: tags[0] || null, blocked: false };
}
export function tagSummary(sel) {
  const t = sel.tags || [];
  if (!t.length) return `선택 안 함 · 0/${MAX_TAGS}`;
  const first = TAG_LABEL[t[0]] + (t[0] === THEME_TAG && sel.theme ? `(${sel.theme})` : '');
  return `${first}${t.length > 1 ? ` 외 ${t.length - 1}` : ''} · ${t.length}/${MAX_TAGS}`;
}

const txt = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const posNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const secLabel = (s) => (s ? `${s.name} (${s.code}${s.exchange && s.exchange !== '미확인' ? ' · ' + s.exchange : ''}${s.currency ? ' · ' + s.currency : ''})` : '');
const sameSec = (a, b) => a && b && a.market === b.market && a.code === b.code;
const fmtPx = (p) => (posNum(p) ? Number(p).toLocaleString('en-US', { maximumFractionDigits: 4 }) : '');

function validSecurity(s, label, errors) {
  if (!s || !txt(s.code) || !txt(s.name) || !txt(s.market)) { errors.push(`${label} 종목을 검색해 선택하세요`); return false; }
  return true;
}
function validTags(input, errors) {
  const tags = Array.isArray(input.tags) ? input.tags : [];
  if (!tags.length) errors.push('투자 유형을 1개 이상 선택하세요');
  if (tags.length > MAX_TAGS) errors.push(`투자 유형은 최대 ${MAX_TAGS}개`);
  if (tags.some((t) => !TAG_LABEL[t]) || new Set(tags).size !== tags.length) errors.push('투자 유형 값 오류');
  if (input.theme && !tags.includes(THEME_TAG)) errors.push('세부 테마는 「테마」 선택 시에만 입력');
}

// 기준 가격: auto(검증된 시세 {price, asOf, source}) 또는 manual(가격·출처·시점 필수)
function validRef(ref, errors, required = false) {
  if (!ref || ref.price == null || ref.price === '') { if (required) errors.push('기준 가격을 입력하세요'); return; }
  if (!posNum(ref.price)) errors.push('기준 가격은 양수');
  if (ref.mode === 'manual' && (!txt(ref.source) || !txt(ref.asOf))) errors.push('직접 입력한 기준 가격은 출처와 시점이 필요합니다');
}

export function validateIdea(kind, input) {
  const e = [];
  if (!IDEA_KINDS[kind]) return { ok: false, errors: ['콜 종류 오류'] };
  if (!input || typeof input !== 'object') return { ok: false, errors: ['입력 없음'] };
  if (!['private', 'manager'].includes(input.delivery)) e.push('저장 방식을 선택하세요');
  if (kind === 'alpha') {
    validSecurity(input.security, '', e);
    if (!DIRS.includes(input.direction)) e.push('LONG/SHORT/WATCH를 선택하세요');
    validTags(input, e);
    if (!HORIZONS[input.horizon]) e.push('기간을 선택하세요');
    if (!CONVICTIONS.includes(input.conviction)) e.push('확신도를 선택하세요');
    if (!txt(input.thesis)) e.push('핵심 투자 논리를 입력하세요');
    validRef(input.ref, e);
    if (input.target != null && input.target !== '' && !posNum(input.target)) e.push('목표 가격은 양수');
    if (posNum(input.target) && !(input.ref && posNum(input.ref.price))) e.push('목표 가격을 쓰려면 기준 가격이 필요합니다');
    if (input.direction === 'WATCH' && posNum(input.target)) e.push('WATCH는 목표 가격을 쓰지 않습니다');
  } else if (kind === 'pair') {
    const a = validSecurity(input.long, 'Long', e), b = validSecurity(input.short, 'Short', e);
    if (a && b && sameSec(input.long, input.short)) e.push('Long과 Short에 같은 종목을 고를 수 없습니다');
    validTags(input, e);
    if (!HORIZONS[input.horizon]) e.push('기간을 선택하세요');
    if (!CONVICTIONS.includes(input.conviction)) e.push('확신도를 선택하세요');
    if (!txt(input.thesis)) e.push('상대성과 차별화 근거를 입력하세요');
  } else {
    validSecurity(input.security, '', e);
    if (input.changePct == null || input.changePct === '' || !Number.isFinite(Number(input.changePct))) e.push('주가 등락률을 입력하세요');
    if (input.relPct != null && input.relPct !== '' && !Number.isFinite(Number(input.relPct))) e.push('업종 대비 %p는 숫자');
    if (!['auto', 'manual'].includes(input.changeMode)) e.push('등락률 출처 구분 필요');
    if (!txt(input.facts)) e.push('확인된 사실(움직임 배경)을 입력하세요');
    if (!txt(input.judgment)) e.push('현재 판단을 입력하세요');
    if (!RESPONSES.includes(input.response)) e.push('대응(긍정/관찰/주의)을 선택하세요');
  }
  for (const k of ['thesis', 'diff', 'catalyst', 'invalidation', 'facts', 'inference', 'judgment', 'extra', 'theme']) {
    if (typeof input[k] === 'string' && input[k].length > 2000) e.push('입력이 너무 깁니다(2,000자)');
  }
  return { ok: e.length === 0, errors: e };
}

const tagLine = (input) => (input.tags || []).map((t, i) => `${TAG_LABEL[t]}${t === THEME_TAG && txt(input.theme) ? `(${txt(input.theme, 60)})` : ''}${i === 0 ? '[대표]' : ''}`).join(' · ');
const sgn = (v, u = '%') => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(2)}${u}`;

export function targetReturn(direction, ref, target) {
  if (!posNum(ref) || !posNum(target) || direction === 'WATCH') return null;
  const r = (target / ref - 1) * 100;
  return direction === 'SHORT' ? -r : r;
}

export function buildIdeaText(kind, input, opts = {}) {
  const L = [];
  const head = `[${IDEA_EN[kind]} · ${IDEA_KINDS[kind]}]${opts.dateLabel ? ' ' + opts.dateLabel : ''}`;
  L.push(head);
  if (kind === 'alpha') {
    L.push(`${input.direction} | ${secLabel(input.security)}`);
    L.push(`기간 ${input.horizon} · 확신도 ${input.conviction}`);
    L.push(`투자 유형: ${tagLine(input)}`);
    if (input.ref && posNum(input.ref.price)) L.push(`기준 가격: ${fmtPx(input.ref.price)} (${input.ref.mode === 'auto' ? '시세 자동' : '직접 입력'} · ${txt(input.ref.asOf, 40)}${txt(input.ref.source) ? ' · ' + txt(input.ref.source, 80) : ''})`);
    const tr = targetReturn(input.direction, input.ref && input.ref.price, input.target);
    if (posNum(input.target)) L.push(`목표 가격: ${fmtPx(input.target)}${tr != null ? ` (방향 기준 ${sgn(tr)})` : ''}`);
    L.push(''); L.push('[핵심 투자 논리]'); L.push(txt(input.thesis));
    if (txt(input.diff)) { L.push(''); L.push('[시장과 다른 시각]'); L.push(txt(input.diff)); }
    if (txt(input.catalyst)) { L.push(''); L.push('[촉매]'); L.push(txt(input.catalyst)); }
    if (txt(input.invalidation)) { L.push(''); L.push('[판단 철회 조건]'); L.push(txt(input.invalidation)); }
  } else if (kind === 'pair') {
    L.push(`LONG ${secLabel(input.long)}`);
    L.push(`SHORT ${secLabel(input.short)}`);
    L.push(`기간 ${input.horizon} · 확신도 ${input.conviction}`);
    L.push(`투자 유형: ${tagLine(input)}`);
    L.push(''); L.push('[상대성과 차별화 근거]'); L.push(txt(input.thesis));
    if (txt(input.catalyst)) { L.push(''); L.push('[촉매]'); L.push(txt(input.catalyst)); }
    if (txt(input.invalidation)) { L.push(''); L.push('[판단 철회 조건]'); L.push(txt(input.invalidation)); }
  } else {
    L.push(`${secLabel(input.security)}`);
    const ch = Number(input.changePct), rel = input.relPct === '' || input.relPct == null ? null : Number(input.relPct);
    L.push(`등락률 ${sgn(ch)}${rel != null ? ` · 업종 대비 ${sgn(rel, '%p')}` : ''} (${input.changeMode === 'auto' ? '시세 자동' : '직접 입력'}${txt(input.asOf) ? ' · ' + txt(input.asOf, 40) : ''})`);
    L.push(''); L.push('[확인된 사실]'); L.push(txt(input.facts));
    if (txt(input.inference)) { L.push(''); L.push('[추정 · 미확인]'); L.push(txt(input.inference)); }
    L.push(''); L.push('[현재 판단]'); L.push(txt(input.judgment));
    L.push(`대응: ${input.response}`);
    if (txt(input.extra)) { L.push(''); L.push('[추가 의견]'); L.push(txt(input.extra)); }
  }
  return L.join('\n');
}

// ── 방향성 성과 (가격수익률, 배당·대차·비용·환율 미반영 — 권장안, 사용자 확정 전) ──
//   P0 = 확정 후 첫 거래일 시가 (09:00 KST 이전 확정은 당일)
//   n거래일 성과 = P0일을 1일째로 n번째 거래일 종가 / P0 − 1 (SHORT 부호 반전)
export function directionalPerf(call, series, horizons = CHECKPOINTS) {
  if (!series || !series.length) return { status: 'no_prices' };
  const days = series.map((r) => r.d);
  const e = effectiveDay(call.confirmedAt, days);
  if (!e) return { status: 'pending' };
  const i0 = days.indexOf(e);
  const p0 = series[i0].o;
  if (!posNum(p0)) return { status: 'no_open', day: e };
  const sign = call.direction === 'SHORT' ? -1 : 1;
  const out = { status: 'ok', day: e, p0, points: {} };
  for (const n of horizons) {
    const r = series[i0 + n - 1];
    out.points[n] = r && posNum(r.c) ? sign * (r.c / p0 - 1) * 100 : null;
  }
  return out;
}

// 롱숏: 두 종목 공통 거래일 기준. 스프레드(%p) = L수익률 − S수익률, 50/50 모의 = 0.5 × 스프레드
export function pairPerf(call, sL, sS, horizons = CHECKPOINTS) {
  if (!sL || !sL.length || !sS || !sS.length) return { status: 'no_prices' };
  if (call.long.currency !== call.short.currency) return { status: 'cross_ccy' };
  const mS = new Map(sS.map((r) => [r.d, r]));
  const common = sL.filter((r) => mS.has(r.d)).map((r) => ({ d: r.d, L: r, S: mS.get(r.d) }));
  const e = effectiveDay(call.confirmedAt, common.map((r) => r.d));
  if (!e) return { status: 'pending' };
  const i0 = common.findIndex((r) => r.d === e);
  const l0 = common[i0].L.o, s0 = common[i0].S.o;
  if (!posNum(l0) || !posNum(s0)) return { status: 'no_open', day: e };
  const out = { status: 'ok', day: e, points: {} };
  for (const n of horizons) {
    const r = common[i0 + n - 1];
    if (!r || !posNum(r.L.c) || !posNum(r.S.c)) { out.points[n] = null; continue; }
    const rl = (r.L.c / l0 - 1) * 100, rs = (r.S.c / s0 - 1) * 100;
    out.points[n] = { long: rl, short: rs, spread: rl - rs, sim: 0.5 * (rl - rs) };
  }
  return out;
}

// 통계: 평가 완료 방향성 콜만 (LONG/SHORT 종목콜, 롱숏콜). WATCH·주가콜·초안·테스트 제외
export function trackStats(items) {
  const evals = items.filter((x) => x.evaluated && Number.isFinite(x.ret));
  const wins = evals.filter((x) => x.ret > 0), losses = evals.filter((x) => x.ret < 0);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x.ret, 0) / a.length : null);
  const aw = avg(wins), al = avg(losses);
  return {
    n: evals.length, wins: wins.length, losses: losses.length, flat: evals.length - wins.length - losses.length,
    hitRate: evals.length ? wins.length / evals.length * 100 : null,
    avgWin: aw, avgLoss: al, payoff: aw != null && al != null && al !== 0 ? aw / Math.abs(al) : null,
    small: evals.length < 10,
  };
}
