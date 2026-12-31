// 실전 기록 차트용 시장 시세 (2026-12-31, v10)
// 원칙
//   - 화면 조회 때마다 외부 API를 부르지 않는다: 일별 종가를 DB(market_daily)에 쌓고 하루 1회만 갱신
//   - 출처는 기존 ATLAS(KIS) 인프라만 사용. 환율은 기존 frankfurter(ECB 기준환율)
//   - 종목은 ATLAS 종목표에서 '정확히 같은' 심볼·코드·이름일 때만 연결. 비슷한 종목으로 대신 잇지 않는다
//   - 결측은 채우지 않는다. 시세가 없으면 이유와 함께 '미확보'
//   - 공개 (사용자 결정 2026-12-31): 원 시세는 내보내지 않고 첫 값=100 지수로만. MARKET_PUBLIC=0 이면 주인장 전용
import { neon } from '@neondatabase/serverless';

const ATLAS = 'https://atlas-market-kis.pages.dev';
const H = () => ({ headers: { 'X-ATLAS-ACCESS-PIN': process.env.ATLAS_PIN || '' } });
const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
const ymd = (v) => { const s = String(v); return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10); };
const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const kstDay = (d = kstNow()) => d.toISOString().slice(0, 10);
const MARKET_OF = { KR: 'KR', US: 'US', JP: 'JP', HK: 'HK', CN: 'CN' };

let ready = false;
async function ensure(sql) {
  if (ready) return;
  await sql`CREATE TABLE IF NOT EXISTS market_daily (sym text NOT NULL, d text NOT NULL, c double precision NOT NULL, cur text NOT NULL, src text, PRIMARY KEY (sym, d))`;
  await sql`CREATE TABLE IF NOT EXISTS market_sync (k text PRIMARY KEY, v text, at timestamptz DEFAULT now())`;
  ready = true;
}

// 하루 1회 갱신 기준: 국내 장 마감 반영(16:30 KST) 이후 첫 조회. 미국 종가는 다음 날 아침 반영
export function refreshDue(lastDay, now = kstNow()) {
  const today = kstDay(now);
  const afterClose = now.getUTCHours() * 60 + now.getUTCMinutes() >= 16 * 60 + 30;
  const target = afterClose ? today : kstDay(new Date(now.getTime() - 864e5));
  return !lastDay || lastDay < target;
}

async function getJson(url) {
  const r = await fetch(url, H());
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// ATLAS 종목표에서 정확히 일치하는 종목 찾기 (심볼 → 코드 → 이름 순, 모두 '같음'만)
export function matchUniverse(item, lists) {
  const rows = lists[item.market] || [];
  const nm = norm(item.name), cd = item.code ? norm(item.code) : null;
  return rows.find((r) => cd && norm(r.symbol) === cd)
    || rows.find((r) => norm(r.symbol) === nm)
    || rows.find((r) => norm(r.name) === nm)
    || null;
}

async function fetchAll(items) {
  const out = { series: {}, unavailable: {}, errors: [] };
  // KOSPI: ATLAS 수급 API 시장 일별 (KIS 국내 지수). 행 [날짜, …, 종가(4)]
  try {
    const j = await getJson(`${ATLAS}/api/u/flow/market?mk=KSP`);
    const rows = (j.rows || []).map((r) => [ymd(r[0]), Number(r[4])]).filter((x) => x[1] > 0);
    if (rows.length) out.series.KOSPI = { cur: 'KRW', rows, src: 'ATLAS 수급 API · KIS 국내지수 종가' };
    else out.unavailable.KOSPI = 'ATLAS 응답에 KOSPI 종가 없음';
  } catch (e) { out.unavailable.KOSPI = 'ATLAS 조회 실패'; out.errors.push('KOSPI ' + e.message); }
  // S&P500: ATLAS v18.9 일별 종가 보관분 (KIS 해외지수 SPX). ATLAS 미배포·백필 전이면 사유만 표시
  try {
    const j = await getJson(`${ATLAS}/api/u/val/spxd?limit=800`);
    const rows = (j.rows || []).map((r) => [ymd(r[0]), Number(r[1])]).filter((x) => x[1] > 0);
    if (rows.length) out.series.SPX = { cur: 'USD', rows, src: 'ATLAS · KIS 해외지수 SPX 종가' };
    else out.unavailable.SPX = 'ATLAS S&P500 일별 종가 백필 전';
  } catch (e) {
    if (/HTTP 404/.test(e.message)) out.unavailable.SPX = 'ATLAS에 S&P500 일별 경로 미배포';
    else { out.unavailable.SPX = 'ATLAS 조회 실패'; out.errors.push('SPX ' + e.message); }
  }

  // 종목: ATLAS 유니버스 목록 → 정확히 일치하는 종목만 /api/u/px 일별 종가
  const markets = [...new Set(items.map((x) => x.market).filter((m) => MARKET_OF[m]))];
  const lists = {};
  await Promise.all(markets.map(async (m) => {
    try { lists[m] = (await getJson(`${ATLAS}/api/u/list?market=${m}&limit=3000`)).rows || []; }
    catch (e) { lists[m] = []; out.errors.push('list ' + m + ' ' + e.message); }
  }));
  for (const it of items) {
    const u = matchUniverse(it, lists);
    if (!u) { out.unavailable[it.name] = 'ATLAS 종목표에 같은 종목 없음 (ETF 등 미수집)'; continue; }
    try {
      const j = await getJson(`${ATLAS}/api/u/px?id=${encodeURIComponent(u.id)}&limit=400`);
      const rows = (j.rows || []).map((r) => [ymd(r.d), Number(r.c)]).filter((x) => x[1] > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (rows.length) out.series[it.name] = { cur: it.currency, rows, src: `ATLAS 일별 종가 · ${u.exchange || it.market} ${u.symbol}` };
      else out.unavailable[it.name] = 'ATLAS 일별 종가 없음';
    } catch (e) { out.unavailable[it.name] = 'ATLAS 조회 실패'; out.errors.push(it.name + ' ' + e.message); }
  }
  // 환율 (원화 환산용): ECB 기준환율 일별
  const curs = [...new Set(Object.values(out.series).map((s) => s.cur).filter((c) => c && c !== 'KRW'))];
  out.fx = {};
  const from = kstDay(new Date(Date.now() - 400 * 864e5));
  await Promise.all(curs.map(async (c) => {
    try {
      const j = await (await fetch(`https://api.frankfurter.app/${from}..?from=${c}&to=KRW`)).json();
      out.fx[c] = Object.entries(j.rates || {}).map(([d, v]) => [d, Number(v.KRW)]).filter((x) => x[1] > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    } catch (e) { out.errors.push('fx ' + c + ' ' + e.message); }
  }));
  return out;
}

// items: [{ name, code, market, currency }] — 매매일지에 나온 종목
export async function loadMarket(items, { force = false } = {}) {
  if (!process.env.ATLAS_PIN) return { status: 'no_source', note: 'ATLAS_PIN 미설정 · 시장 시세 미연결' };
  const sql = neon(process.env.DATABASE_URL);
  await ensure(sql);
  const meta = (await sql`SELECT v, at FROM market_sync WHERE k = 'meta'`)[0];
  const prev = meta ? JSON.parse(meta.v) : null;
  // 출처 구성 버전: 수집 대상이 바뀌면(예: v2 = S&P500 추가) 다음 조회에서 한 번 다시 수집
  const sig = 'src2|' + items.map((x) => x.name).sort().join('|');
  // 직전 수집이 실패(오류 기록)했으면 10분 뒤 다시 시도 (PIN 교체 등 즉시 반영)
  const failedRetry = prev && prev.errors && prev.errors.length && (!prev.refreshedAt || Date.now() - Date.parse(prev.refreshedAt) > 10 * 60e3);
  if (force || !prev || refreshDue(prev.day) || prev.sig !== sig || failedRetry) {
    // 동시 갱신 방지: 먼저 날짜를 찍고 수집
    await sql`INSERT INTO market_sync (k, v, at) VALUES ('meta', ${JSON.stringify({ ...(prev || {}), day: kstDay(), sig, running: true })}, now())
      ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, at = now()`;
    const got = await fetchAll(items);
    const rows = [];
    for (const [k, s] of Object.entries(got.series)) for (const [d, c] of s.rows) rows.push([k, d, c, s.cur, s.src]);
    for (const [c, fx] of Object.entries(got.fx)) for (const [d, v] of fx) rows.push(['FX:' + c, d, v, 'KRW', 'frankfurter(ECB)']);
    for (let i = 0; i < rows.length; i += 500) {
      const b = rows.slice(i, i + 500);
      await sql(
        `INSERT INTO market_daily (sym, d, c, cur, src) SELECT * FROM UNNEST($1::text[], $2::text[], $3::float8[], $4::text[], $5::text[])
         ON CONFLICT (sym, d) DO UPDATE SET c = EXCLUDED.c, cur = EXCLUDED.cur, src = EXCLUDED.src`,
        [b.map((r) => r[0]), b.map((r) => r[1]), b.map((r) => r[2]), b.map((r) => r[3]), b.map((r) => r[4])]);
    }
    await sql`UPDATE market_sync SET v = ${JSON.stringify({ day: kstDay(), sig, unavailable: got.unavailable, src: Object.fromEntries(Object.entries(got.series).map(([k, s]) => [k, s.src])), errors: got.errors.slice(0, 10), refreshedAt: new Date().toISOString() })}, at = now() WHERE k = 'meta'`;
  }
  const m2 = JSON.parse((await sql`SELECT v FROM market_sync WHERE k = 'meta'`)[0].v);
  const all = await sql`SELECT sym, d, c, cur FROM market_daily WHERE d >= ${kstDay(new Date(Date.now() - 400 * 864e5))} ORDER BY sym, d`;
  const series = {}, fx = {};
  for (const r of all) {
    if (r.sym.startsWith('FX:')) (fx[r.sym.slice(3)] ||= []).push([r.d, r.c]);
    else (series[r.sym] ||= { cur: r.cur, rows: [] }).rows.push([r.d, r.c]);
  }
  // 공개용: 원 시세 대신 첫 값=100으로 환산한 지수만 내보낸다 (기간 수익률 계산에는 비율만 필요)
  for (const [k, s] of Object.entries(series)) {
    s.src = (m2.src || {})[k] || '';
    const c0 = s.rows.length ? s.rows[0][1] : null;
    s.rows = c0 ? s.rows.map(([d, c]) => [d, Math.round((c / c0) * 1e8) / 1e6]) : [];
    s.rebased = true;
  }
  return { status: 'ok', refreshedAt: m2.refreshedAt || null, series, fx, unavailable: m2.unavailable || {}, diag: (m2.errors || []).map((e) => String(e).slice(0, 80)), basis: '일별 종가 · 기간 시작 기준가 대비 가격수익률 · 외화는 ECB 기준환율로 원화 환산 · 배당 제외 · 원 시세 비공개(지수화)' };
}
