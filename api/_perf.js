// 매매일지 → 공개 수익률 계산기 (v2, 2026-12-31)
// 원칙
//   - 공개 결과에는 수량·금액·원문을 절대 넣지 않는다 (타점 단가·수익률·날짜·사유만)
//   - 세전·수수료 전 기준
//   - 단가는 이동평균법: 추가 매수 시 평균단가 갱신, 매도 시 평균단가 대비 수익률
//   - 누적 수익률은 금액 가중: Σ실현손익 ÷ Σ매도분 매입원가 (외화는 매도일 환율로 가중치만 원화 환산 = 현지통화 기준)
//   - 원화 손익률(신규): 매수 원화원가(매수일 환율) 대비 매도 원화대금(매도일 환율) → 환차 포함
//   - 승률·평균 수익률·평균 보유는 '매매 단위'(첫 매수 ~ 전량 매도) 기준. 분할 체결이 여러 건으로 세지지 않는다
// v2 변경
//   - 과거 기록 통화 재판별: 원문을 개선된 해석기로 다시 읽어 국내 ETF가 외화로 저장된 경우 보정 (기록은 수정하지 않음)
//   - 종목 키 정규화: 국내는 ATLAS 종목표로 이름 → 코드, 띄어쓰기·대소문자 무시
//   - 짝 없는 매도·초과 매도·중복 의심 체결은 조용히 빼지 않고 issues 로 알린다 (공개 응답에서는 제외)
import { detectCurrency, parseFill } from './_parse.js';

const num = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));

// 공개용 사유: 금액·수량·단가·연락처처럼 보이는 부분은 가린다 (원본 기록은 그대로)
const MONEY = /(?:[$₩¥€£]\s*\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:억\s*원?|천만\s*원?|백만\s*원?|만\s*원?|천\s*원|원|주|달러|불|엔|위안|USD|KRW|JPY|HKD|CNY)(?![가-힣A-Za-z]))/g;
export function safeReason(s) {
  let t = String(s || '');
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[비공개]');
  t = t.replace(/\b0\d{1,2}[-\s.]?\d{3,4}[-\s.]?\d{4}\b/g, '[비공개]');
  t = t.replace(/\b\d{2,6}-\d{2,6}-\d{2,8}\b/g, '[비공개]');
  t = t.replace(MONEY, '[비공개]');
  return t.replace(/(\[비공개\]\s*){2,}/g, '[비공개] ').trim();
}

export const MARKET_BY_CUR = { KRW: 'KR', USD: 'US', JPY: 'JP', HKD: 'HK', CNY: 'CN' };
export const normName = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();

const dayKST = (d) => d.toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 10);
const daysBetween = (a, b) => Math.max(0, Math.round((b - a) / 86400000));
const r2 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100);

// 일지 1건 → 체결 이벤트 (해석 불가·모의·공개제외·중복의심이면 null)
//   issues 배열을 주면 중복 의심·통화 보정 내역을 넣는다
export function parsePost(p, issues = null) {
  const title = String(p.title || '');
  const body = String(p.body || '');
  if (/^\[모의\]/.test(title) || body.includes('[구분] 모의 테스트')) return null;
  if (body.includes('[공개제외]')) return null;

  const t = title.match(/^(매수|매도)\s+(.+?)\s+([\d,]+)주\s+@([\d,.]+)/);
  if (!t) return null;
  const side = t[1];
  let name = t[2].trim();
  const qty = num(t[3]);
  const price = num(t[4]);
  if (!(qty > 0) || !(price > 0)) return null;
  const at = new Date(p.posted_at);

  if (body.includes('[중복의심]') && !body.includes('[중복아님]')) {
    if (issues) issues.push({ type: 'duplicate', name, date: dayKST(at), side, text: '60초 안에 같은 체결 문자가 다시 와 성과에서 제외' });
    return null;
  }

  const fill = body.match(/^\[체결\][^\n]*\((\w{1,12})\)/m);
  let code = fill ? fill[1] : null;

  const cm = body.match(/^\[통화\]\s*([A-Z]{3})/m);
  const raw = (body.split('\n---\n')[1] || '').replace(/^\[원문\]\s*/, '');
  const override = body.match(/^\[통화수정\]\s*([A-Z]{3})/m); // 과거 기록 통화 정정용 (수동)
  const manual = body.includes('[입력] 미니앱 수기');
  let currency = override ? override[1] : cm ? cm[1] : detectCurrency(raw);
  let explicit = Boolean(override || cm);
  let fixedFrom = null;

  // 자동 체결 문자 기록: 원문을 개선된 해석기로 다시 읽어 통화가 달라지면 보정
  if (!override && !manual && raw) {
    const f = parseFill(raw);
    if (f.kind === 'fill' && f.ok && f.side === side && f.currency !== currency) {
      fixedFrom = { currency, name };
      currency = f.currency;
      if (f.symbol) name = f.symbol;
      if (f.code) code = f.code;
      explicit = true;
      if (issues) issues.push({ type: 'currency_fixed', name, date: dayKST(at), side, text: `통화 ${fixedFrom.currency} → ${currency} 보정${fixedFrom.name !== name ? ` · 종목명 ${fixedFrom.name} → ${name}` : ''}` });
    }
  }

  const rm = body.match(/^\[사유\]\s*([\s\S]*?)(?=\n\[|\n---|$)/m);
  let reason = rm ? rm[1].trim() : '';
  if (!reason || reason.includes('답장 대기')) reason = '';
  reason = safeReason(reason);

  const sm = body.match(/^\[섹터\]\s*([^\n]+)/m); // 수동 섹터 지정 (ATLAS 분류보다 우선)
  const sectorOverride = sm ? sm[1].trim().slice(0, 20) : null;

  return { id: p.id, side, name, code, qty, price, currency, explicitCurrency: explicit, sectorOverride, reason, at, fixed: Boolean(fixedFrom) };
}

// 같은 날·같은 방향·같은 단가로 이어진 체결은 타임라인에서 한 줄로 묶는다
function pushStep(steps, s) {
  const last = steps[steps.length - 1];
  if (last && last.type === s.type && last.date === s.date && last.price === s.price) {
    last.fills += 1;
    if (s.reason && !last.reason) last.reason = s.reason;
    if (s.type === 'buy') last.avgAfter = s.avgAfter;
    else { last.partial = s.partial; last.returnPct = s.returnPct; last._cw = (last._cw || 0) + (s._cw || 0); last._pw = (last._pw || 0) + (s._pw || 0); }
    return;
  }
  steps.push({ ...s, fills: 1 });
}

// fx(currency, dateStr) → 1단위당 원화. 없으면 null
// sectorOf(name, code) → { sector, sub } | null  (ATLAS 분류)
// codeOf(name) → 국내 6자리 코드 | null  (ATLAS 종목표, 키 정규화용)
export function computePerformance(posts, fx = () => null, sectorOf = () => null, codeOf = () => null) {
  const issues = [];
  const raw = [];
  const events = posts.map((p) => parsePost(p, raw)).filter(Boolean).sort((a, b) => a.at - b.at || a.id - b.id);
  // 통화 보정은 종목당 한 줄로 (매수·매도마다 반복하지 않음)
  const seenFix = new Set();
  for (const it of raw) {
    if (it.type === 'currency_fixed') { if (seenFix.has(it.name)) continue; seenFix.add(it.name); }
    issues.push(it);
  }

  const keyOf = (e) => {
    if (!e.code && e.currency === 'KRW') { const c = codeOf(e.name); if (c) e.code = c; }
    return e.code || 'N:' + normName(e.name);
  };

  const pos = new Map();
  const closed = [];     // 매도 1건 = 1행 (이전 형식 유지)
  const rounds = [];     // 매매 단위: 첫 매수 ~ 전량 매도
  const markers = [];
  let pnlKrw = 0, costKrw = 0, fxMissing = 0;
  let krwPnl = 0, krwCost = 0, krwComplete = true; // 환차 포함 원화 손익
  const stocks = new Map();
  const stockOf = (k, e) => {
    let s = stocks.get(k);
    if (!s) { s = { name: e.name, code: e.code, currency: e.currency, buys: 0, sells: 0, buyKrw: 0, soldCostKrw: 0, pnlKrw: 0, override: null }; stocks.set(k, s); }
    if (e.sectorOverride) s.override = e.sectorOverride;
    if (e.code && !s.code) s.code = e.code;
    s.currency = e.currency;
    return s;
  };

  for (const e of events) {
    const key = keyOf(e);
    let p = pos.get(key);
    // 같은 종목인데 한쪽만 통화가 명시된 경우(과거 기록) 명시된 통화를 따른다
    if (p && p.qty > 0 && e.currency !== p.currency) {
      if (e.explicitCurrency && !p.explicitCurrency) {
        p.currency = e.currency; p.explicitCurrency = true;
        for (const m of p.marks) { m.currency = e.currency; m.market = MARKET_BY_CUR[e.currency]; }
      }
      else if (!e.explicitCurrency) e.currency = p.currency;
      else issues.push({ type: 'currency_mismatch', name: p.name, date: dayKST(e.at), side: e.side, text: `같은 종목의 통화가 ${p.currency} / ${e.currency}로 다름` });
    }
    const day = dayKST(e.at);
    const rate = fx(e.currency, day);

    if (e.side === '매수') {
      if (!p || p.qty <= 0) {
        p = { qty: 0, avg: 0, avgKrw: 0, krwOk: true, openedAt: e.at, name: e.name, code: e.code, currency: e.currency, explicitCurrency: e.explicitCurrency, buys: [], marks: [], steps: [], rPnl: 0, rCost: 0, rKrwPnl: 0, rKrwCost: 0, rPnlW: 0, rCostW: 0, sellReasons: [] };
        pos.set(key, p);
      }
      if (e.code && !p.code) p.code = e.code;
      const nq = p.qty + e.qty;
      p.avg = (p.avg * p.qty + e.price * e.qty) / nq;
      if (rate) p.avgKrw = (p.avgKrw * p.qty + e.price * rate * e.qty) / nq; else p.krwOk = false;
      p.qty = nq;
      p.buys.push({ date: day, price: e.price, reason: e.reason });
      pushStep(p.steps, { type: 'buy', date: day, price: e.price, reason: e.reason, avgAfter: r2(p.avg) });
      { const st = stockOf(key, e); st.buys++; if (rate) st.buyKrw += e.price * e.qty * rate; else fxMissing++; }
      const mk = { type: 'buy', name: e.name, code: p.code, market: MARKET_BY_CUR[p.currency], currency: p.currency, date: day, price: e.price };
      p.marks.push(mk); markers.push(mk);
      continue;
    }

    // 매도
    if (!p || p.qty <= 0) {
      issues.push({ type: 'unmatched_sell', name: e.name, date: day, side: '매도', text: '맞는 매수 기록이 없어 성과에서 제외' });
      continue;
    }
    if (e.qty > p.qty) issues.push({ type: 'oversell', name: p.name, date: day, side: '매도', text: '기록된 보유 수량보다 많이 매도 · 초과분 제외' });
    const q = Math.min(e.qty, p.qty);
    const ret = e.price / p.avg - 1;
    const st = stockOf(key, e); st.sells++;
    if (rate) {
      pnlKrw += (e.price - p.avg) * q * rate; costKrw += p.avg * q * rate;
      st.pnlKrw += (e.price - p.avg) * q * rate; st.soldCostKrw += p.avg * q * rate;
      p.rPnlW += (e.price - p.avg) * q * rate; p.rCostW += p.avg * q * rate;
      if (p.krwOk) { const pk = e.price * q * rate - p.avgKrw * q; krwPnl += pk; krwCost += p.avgKrw * q; p.rKrwPnl += pk; p.rKrwCost += p.avgKrw * q; }
      else krwComplete = false;
    } else { fxMissing++; krwComplete = false; }
    p.rPnl += (e.price - p.avg) * q; p.rCost += p.avg * q;
    if (e.reason) p.sellReasons.push(e.reason);
    const partial = e.qty < p.qty;
    closed.push({
      name: p.name, code: p.code, market: MARKET_BY_CUR[p.currency], currency: p.currency,
      buyDate: dayKST(p.openedAt), avgEntry: r2(p.avg), entries: p.buys.map((b) => ({ date: b.date, price: b.price })),
      sellDate: day, sellPrice: e.price,
      returnPct: r2(ret * 100), holdDays: daysBetween(p.openedAt, e.at),
      buyReasons: p.buys.map((b) => b.reason).filter(Boolean), sellReason: e.reason,
      partial,
    });
    pushStep(p.steps, { type: 'sell', date: day, price: e.price, reason: e.reason, returnPct: r2(ret * 100), partial, _cw: rate ? p.avg * q * rate : 0, _pw: rate ? (e.price - p.avg) * q * rate : 0 });
    markers.push({ type: 'sell', name: p.name, code: p.code, market: MARKET_BY_CUR[p.currency], currency: p.currency, date: day, price: e.price, returnPct: r2(ret * 100) });
    p.qty -= q;
    if (p.qty <= 0) {
      rounds.push(roundOf(p, e.at));
      pos.delete(key);
    }
  }

  function roundOf(p, endAt) {
    const firstBuy = p.buys.find((b) => b.reason);
    return {
      name: p.name, code: p.code, market: MARKET_BY_CUR[p.currency], currency: p.currency,
      buyDate: dayKST(p.openedAt), sellDate: endAt ? dayKST(endAt) : null,
      holdDays: daysBetween(p.openedAt, endAt || new Date()),
      returnPct: p.rCost > 0 ? r2((p.rPnl / p.rCost) * 100) : null,           // 현지통화, 매도 금액 가중
      _costW: p.rCostW, _pnlW: p.rPnlW,                                          // 매도일 환율 원화 가중 (공개 전 % 로 바꿈)
      krwReturnPct: p.rKrwCost > 0 ? r2((p.rKrwPnl / p.rKrwCost) * 100) : null, // 환차 포함 (외화만 의미)
      buyCount: p.buys.length, sellCount: p.steps.filter((s) => s.type === 'sell').reduce((a, s) => a + s.fills, 0),
      firstBuyReason: firstBuy ? firstBuy.reason : '', lastSellReason: p.sellReasons.length ? p.sellReasons[p.sellReasons.length - 1] : '',
      steps: p.steps,
    };
  }

  const open = [...pos.values()].filter((p) => p.qty > 0).map((p) => {
    const r = roundOf(p, null);
    return {
      name: p.name, code: p.code, market: MARKET_BY_CUR[p.currency], currency: p.currency,
      buyDate: dayKST(p.openedAt), avgEntry: r2(p.avg), entries: p.buys.map((b) => ({ date: b.date, price: b.price })),
      reasons: p.buys.map((b) => b.reason).filter(Boolean),
      holdDays: r.holdDays, partialRealizedPct: r.returnPct, buyCount: r.buyCount, sellCount: r.sellCount,
      firstBuyReason: r.firstBuyReason, steps: r.steps,
    };
  });

  const n = rounds.length;
  const wins = rounds.filter((c) => c.returnPct > 0).length;
  const summary = {
    closedTrades: n,                 // 매매 단위 (v2: 분할 매도 1건씩 세지 않음)
    sellFills: closed.length,        // 매도 체결 수 (참고)
    openPositions: open.length,
    cumulativeReturnPct: costKrw > 0 ? r2((pnlKrw / costKrw) * 100) : null,
    krwReturnPct: krwCost > 0 ? r2((krwPnl / krwCost) * 100) : null,
    krwComplete,
    winRatePct: n ? r2((wins / n) * 100) : null,
    wins, losses: n - wins,
    avgReturnPct: n ? r2(rounds.reduce((s, c) => s + (c.returnPct || 0), 0) / n) : null,
    avgHoldDays: n ? r2(rounds.reduce((s, c) => s + c.holdDays, 0) / n) : null,
    fxMissing,
  };

  // ── 종목별·섹터별 (비중 = 누적 매입원가 기준 %, 금액은 내보내지 않음) ──
  const totalBuy = [...stocks.values()].reduce((a, x) => a + x.buyKrw, 0);
  const pct = (x) => (totalBuy > 0 ? r2((x / totalBuy) * 100) : null);
  const openByKey = new Map(open.map((o) => [o.code || 'N:' + normName(o.name), o]));
  const stockRows = [];
  const secMap = new Map();
  for (const [k, x] of stocks) {
    const at = x.override ? { sector: x.override, sub: '' } : sectorOf(x.name, x.code) || { sector: '미분류', sub: '' };
    const op = openByKey.get(k);
    const openCost = op ? Math.max(0, x.buyKrw - x.soldCostKrw) : 0; // 보유분 원가 (근사: 매수일 환율)
    if (op) { op.sector = at.sector; op.costSharePct = pct(openCost); }
    for (const r of rounds) if ((r.code || 'N:' + normName(r.name)) === k) r.sector = at.sector;
    stockRows.push({
      name: x.name, code: x.code, market: MARKET_BY_CUR[x.currency], currency: x.currency,
      sector: at.sector, sub: at.sub || '',
      buys: x.buys, sells: x.sells, holding: Boolean(op),
      weightPct: pct(x.buyKrw),
      realizedReturnPct: x.soldCostKrw > 0 ? r2((x.pnlKrw / x.soldCostKrw) * 100) : null,
      realizedPnlSharePct: pct(x.pnlKrw),
      openCostSharePct: pct(openCost),
      avgEntry: op ? op.avgEntry : null,
    });
    const g = secMap.get(at.sector) || { sector: at.sector, stocks: 0, buyKrw: 0, soldCostKrw: 0, pnlKrw: 0, openCost: 0 };
    g.stocks++; g.buyKrw += x.buyKrw; g.soldCostKrw += x.soldCostKrw; g.pnlKrw += x.pnlKrw; g.openCost += openCost;
    secMap.set(at.sector, g);
  }
  stockRows.sort((a, b) => (b.weightPct || 0) - (a.weightPct || 0));
  const sectors = [...secMap.values()].map((g) => ({
    sector: g.sector, stocks: g.stocks, weightPct: pct(g.buyKrw),
    realizedReturnPct: g.soldCostKrw > 0 ? r2((g.pnlKrw / g.soldCostKrw) * 100) : null,
    realizedPnlSharePct: pct(g.pnlKrw), openCostSharePct: pct(g.openCost),
  })).sort((a, b) => (b.weightPct || 0) - (a.weightPct || 0));

  // 매매 단위별 가중치: 전체 실현 원가 대비 % (금액은 내보내지 않음) → 화면에서 기간별 실현 매매 수익률 재계산
  for (const r of rounds) {
    r.costSharePct = costKrw > 0 && r._costW > 0 ? Math.round((r._costW / costKrw) * 1e6) / 1e4 : null;
    r.pnlSharePct = costKrw > 0 && r._costW > 0 ? Math.round((r._pnlW / costKrw) * 1e6) / 1e4 : null;
    delete r._costW; delete r._pnlW;
  }
  for (const o of open) delete o._costW;
  // 매도 단계별 가중치(Portfolio 실현 누적선용): 같은 기준(전체 실현 원가 대비 %)으로만 내보내고 원 금액은 지운다
  const share = (v) => (costKrw > 0 ? Math.round((v / costKrw) * 1e6) / 1e4 : null);
  for (const x of [...rounds, ...open]) for (const st of x.steps || []) {
    if (st.type === 'sell') { st.costSharePct = st._cw > 0 ? share(st._cw) : null; st.pnlSharePct = st._cw > 0 ? share(st._pw) : null; }
    delete st._cw; delete st._pw;
  }

  return {
    basis: '실현 거래 기준 · 세전·수수료 전 · 이동평균 단가. 누적 수익률은 금액 가중(외화는 매도일 기준환율로 가중치만 원화 환산), 원화 손익률은 체결일 기준환율로 환차 포함. 승률·평균은 매매 단위(첫 매수~전량 매도)',
    summary,
    rounds: rounds.reverse(),
    closed: closed.reverse(),
    open,
    stocks: stockRows,
    sectors,
    markers,
    issues,
  };
}
