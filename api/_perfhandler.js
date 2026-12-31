import { neon } from '@neondatabase/serverless';
import { computePerformance } from './_perf.js';
import { loadMarket } from './_market.js';

// 공개 수익률 API (비버모투 포트폴리오 페이지용)
//   GET /api/performance  (vercel.json rewrite → /api/posts?view=performance)
// 매매일지(비공개)를 읽어 수익률만 계산해서 내보낸다.
// 수량·금액·원문은 응답에 포함되지 않는다. 사유는 공개 (사용자 결정 2026-11-24).
// 일지 본문에 [공개제외] 줄이 있으면 그 체결은 공개 계산에서 빠진다.

const sql = neon(process.env.DATABASE_URL);

// 외화 → 원화 기준환율 (ECB, frankfurter). 누적 수익률의 금액 가중치에만 쓴다.
export async function loadFx(needs) {
  const out = new Map();
  await Promise.all([...needs].map(async (k) => {
    const [cur, date] = k.split('|');
    try {
      const r = await fetch(`https://api.frankfurter.app/${date}?from=${cur}&to=KRW`);
      const j = await r.json();
      const v = j && j.rates && Number(j.rates.KRW);
      if (v > 0) out.set(k, v);
    } catch { /* 환율 실패 → 해당 거래는 누적 가중치에서 제외되고 fxMissing으로 표시 */ }
  }));
  return out;
}

// ATLAS 섹터 분류: ATLAS 공개 화면(index.html)에 들어 있는 종목표에서 읽는다.
// ATLAS에서 분류를 고치면 캐시 만료(6시간) 후 자동 반영. 실패 시 마지막 성공본 사용.
const ATLAS_URL = 'https://atlas-market-kis.pages.dev/';
const SECTOR_TTL_MS = 6 * 3600 * 1000;
let sectorCache = { at: 0, map: null };
const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();

export function buildSectorMap(html) {
  const byCode = new Map(), byTicker = new Map(), byName = new Map(), codeByName = new Map();
  const re = /\{"ticker":"[^{}]*?"sec1":"[^"]*"[^{}]*?\}/g;
  for (const raw of html.match(re) || []) {
    let o; try { o = JSON.parse(raw); } catch { continue; }
    if (!o.sec1) continue;
    const v = { sector: o.sec1, sub: o.sec2 || '' };
    const t = String(o.ticker || '');
    const kr = t.match(/^(\d{6})\s+K[SQ]\b/);
    if (kr && !byCode.has(kr[1])) byCode.set(kr[1], v);
    if (kr) { const k = norm(o.name); if (k && !codeByName.has(k)) codeByName.set(k, kr[1]); }
    const head = norm(t.split(' ')[0]);
    if (head && !byTicker.has(head)) byTicker.set(head, v);
    for (const n of [o.name, o.en]) { const k = norm(n); if (k && !byName.has(k)) byName.set(k, v); }
  }
  return { byCode, byTicker, byName, codeByName, size: byName.size };
}

async function loadSectors() {
  if (sectorCache.map && Date.now() - sectorCache.at < SECTOR_TTL_MS) return sectorCache.map;
  try {
    const r = await fetch(ATLAS_URL, { headers: { 'User-Agent': 'beaverlog-performance' } });
    if (r.ok) {
      const m = buildSectorMap(await r.text());
      if (m.size > 100) sectorCache = { at: Date.now(), map: m };
    }
  } catch { /* ATLAS 응답 실패 → 직전 캐시 유지 */ }
  return sectorCache.map;
}

export function sectorLookup(m) {
  return (name, code) => {
    if (!m) return null;
    if (code && m.byCode.has(code)) return m.byCode.get(code);
    const k = norm(name);
    return m.byName.get(k) || m.byTicker.get(k) || null;
  };
}

// 국내 종목명 → 6자리 코드 (매수·매도 기록의 종목 키 통일용)
export function codeLookup(m) {
  return (name) => (m && m.codeByName ? m.codeByName.get(norm(name)) || null : null);
}

// 보유 종목 현재가: 비버모투 시세 API (국내 6자리 코드·미국 티커만). 실패하면 평가 생략
const QUOTE_URL = 'https://beavermotu.vercel.app/api/quotes?watch=';
async function attachLive(open) {
  await Promise.all((open || []).map(async (o) => {
    const sym = o.code && /^\d{6}$/.test(o.code) ? o.code : (/^[A-Z.]{1,6}$/.test(o.name) ? o.name : null);
    if (!sym || !(o.currency === 'KRW' || o.currency === 'USD')) return;
    try {
      const j = await (await fetch(QUOTE_URL + encodeURIComponent(sym))).json();
      const it = (j.list || []).find((x) => x.sym === sym);
      const px = it ? (o.currency === 'USD' ? it.usd : it.price) : null;
      if (px > 0 && o.avgEntry > 0) { o.livePrice = px; o.evalPct = Math.round((px / o.avgEntry - 1) * 10000) / 100; }
    } catch { /* 시세 실패 → 평가 생략 */ }
  }));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });

  try {
    const posts = await sql`
      SELECT id, title, body, posted_at FROM journal_posts
      WHERE category = '매매일지'
      ORDER BY posted_at ASC`;

    // 1차 계산으로 필요한 환율 목록을 뽑고, 2차 계산에 반영
    const needs = new Set();
    computePerformance(posts, (cur, date) => { if (cur !== 'KRW') needs.add(`${cur}|${date}`); return 1; });
    const [fx, sm] = await Promise.all([loadFx(needs), loadSectors()]);
    const result = computePerformance(posts, (cur, date) => (cur === 'KRW' ? 1 : fx.get(`${cur}|${date}`) || null), sectorLookup(sm), codeLookup(sm));
    await attachLive(result.open);
    result.sectorSource = sm ? `ATLAS (${sm.size}종목)` : 'ATLAS 응답 없음 · 미분류로 표시';

    // 확인 필요 목록(issues)은 주인장 키가 맞을 때만 내보낸다
    const key = String((req.query && req.query.key) || '');
    const owner = Boolean(process.env.VIEW_KEY) && key === process.env.VIEW_KEY;
    if (!owner) delete result.issues;
    // 차트 비교선(시장·종목 일별 종가): 재배포 조건 확인 전이라 기본은 주인장 전용
    const pub = process.env.MARKET_PUBLIC === '1';
    if (owner || pub) {
      const seen = new Map();
      for (const x of [...result.open, ...result.rounds]) if (!seen.has(x.name)) seen.set(x.name, { name: x.name, code: x.code, market: x.market, currency: x.currency });
      try { result.market = await loadMarket([...seen.values()], { force: owner && req.query.refresh === '1' }); }
      catch (e) { console.error('market', e); result.market = { status: 'error', note: '시장 시세 조회 오류' }; }
    } else result.market = { status: 'private', note: '시장 시세는 재배포 조건 확인 전이라 주인장에게만 표시' };
    res.setHeader('Cache-Control', owner ? 'private, no-store' : 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({ ok: true, asof: new Date().toISOString(), owner, ...result });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: 'db error' });
  }
}
