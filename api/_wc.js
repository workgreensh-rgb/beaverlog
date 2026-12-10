// 비중콜 Telegram Mini App 서버 로직 (api/draft.js 의 ?wc= 경로에서 호출)
// Vercel Hobby 함수 12개 한도 때문에 새 함수를 만들지 않고 draft.js에 붙인다.
import crypto from 'node:crypto';
import { sql, tg, splitText } from './_draft.js';
import { UNIVERSE, UNIVERSE_VERSION, SECTOR, validateCall, buildCallText, bmWeights, computeWeightPerf,
  IDEA_KINDS, HORIZONS, CHECKPOINTS, THEME_TAG, validateIdea, buildIdeaText, directionalPerf, pairPerf } from '../wc-core.js';

const STATE_MAX_AGE = 24 * 3600;   // 조회: initData 24시간
const APPROVE_MAX_AGE = 6 * 3600;  // 승인: initData 6시간

// Telegram Mini App initData 서명 검증 (core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)
export function verifyInitData(initData, botToken, maxAgeSec, nowSec = Math.floor(Date.now() / 1000)) {
  if (!initData || !botToken) return { ok: false, error: 'initData 없음' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, error: 'hash 없음' };
  params.delete('hash');
  const dcs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash.length === 64 ? hash : '0'.repeat(64), 'hex');
  if (!crypto.timingSafeEqual(a, b)) return { ok: false, error: '서명 불일치' };
  const authDate = Number(params.get('auth_date'));
  if (!authDate || nowSec - authDate > maxAgeSec) return { ok: false, error: '만료된 접속 정보 — 미니앱을 다시 열어주세요' };
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !user.id) return { ok: false, error: '사용자 정보 없음' };
  return { ok: true, user, authDate };
}

export async function ensureWcTable() {
  await sql`CREATE TABLE IF NOT EXISTS weight_calls (
    id serial PRIMARY KEY,
    uid text UNIQUE NOT NULL,
    sector text NOT NULL,
    status text NOT NULL DEFAULT 'approved',
    sector_view text NOT NULL,
    top_pick text NOT NULL,
    universe jsonb NOT NULL,
    universe_ver int NOT NULL,
    prev_id int,
    prev_target jsonb,
    target jsonb NOT NULL,
    bm jsonb NOT NULL,
    reasons jsonb NOT NULL DEFAULT '{}'::jsonb,
    comment text,
    text text NOT NULL,
    steps jsonb NOT NULL DEFAULT '{}'::jsonb,
    approved_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
  )`;
  // 테스트 기록 제외 표시 (삭제 대신, 2026-12-08). 기존 행은 false
  await sql`ALTER TABLE weight_calls ADD COLUMN IF NOT EXISTS excluded boolean NOT NULL DEFAULT false`;
}

// 종목콜·롱숏콜·주가콜 기록 (비공개). 정정·철회는 새 행으로 남기고 원문은 바꾸지 않는다
export async function ensureIdeaTable() {
  await sql`CREATE TABLE IF NOT EXISTS idea_calls (
    id serial PRIMARY KEY,
    uid text UNIQUE NOT NULL,
    kind text NOT NULL,
    status text NOT NULL DEFAULT 'confirmed',
    delivery text NOT NULL DEFAULT 'private',
    payload jsonb NOT NULL,
    tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    primary_tag text,
    securities jsonb NOT NULL DEFAULT '[]'::jsonb,
    text text NOT NULL,
    steps jsonb NOT NULL DEFAULT '{}'::jsonb,
    excluded boolean NOT NULL DEFAULT false,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
  )`;
}

const rowToCall = (r) => r && ({
  id: r.id, sectorView: r.sector_view, topPick: r.top_pick, target: r.target, prevTarget: r.prev_target,
  reasons: r.reasons, comment: r.comment, text: r.text, steps: r.steps, status: r.status,
  approvedAt: new Date(r.approved_at).toISOString(), excluded: Boolean(r.excluded),
});
const rowToIdea = (r) => r && ({
  id: r.id, kind: r.kind, status: r.status, delivery: r.delivery, payload: r.payload, tags: r.tags, primaryTag: r.primary_tag,
  securities: r.securities, text: r.text, steps: r.steps, excluded: Boolean(r.excluded), confirmedAt: new Date(r.confirmed_at).toISOString(),
});

async function lastApproved() {
  const rows = await sql`SELECT * FROM weight_calls WHERE status IN ('approved','partial') AND excluded = false ORDER BY approved_at DESC, id DESC LIMIT 1`;
  return rowToCall(rows[0]);
}

const kstLabel = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' KST';

// 인증: 미니앱(initData + 주인 ID) 또는 사이트 열람 키(VIEW_KEY)
function authorize(req, maxAge) {
  const owner = (process.env.OWNER_CHAT_ID || '').trim();
  const init = req.headers['x-tg-init-data'];
  if (init) {
    const v = verifyInitData(String(init), process.env.TG_TOKEN, maxAge);
    if (!v.ok) return { ok: false, code: 401, error: v.error };
    if (!owner || String(v.user.id) !== owner) return { ok: false, code: 403, error: '권한 없음' };
    return { ok: true, via: 'telegram' };
  }
  const key = String((req.query && req.query.key) || '');
  if (process.env.VIEW_KEY && key === process.env.VIEW_KEY) return { ok: true, via: 'viewkey' };
  return { ok: false, code: 401, error: '인증 필요' };
}

function parseBody(req) {
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b;
}

function cleanInput(b) {
  const target = {}, reasons = {};
  for (const s of UNIVERSE) {
    const w = b.target ? b.target[s.code] : undefined;
    target[s.code] = typeof w === 'number' ? w : Number.NaN;
    if (b.reasons && typeof b.reasons[s.code] === 'string') reasons[s.code] = b.reasons[s.code].slice(0, 600);
  }
  return { sectorView: b.sectorView, topPick: b.topPick, target, reasons, comment: typeof b.comment === 'string' ? b.comment.slice(0, 2100) : '' };
}

// ── ATLAS 재활용 ──
const ATLAS = 'https://atlas-market-kis.pages.dev';
const atlasH = () => ({ headers: { 'X-ATLAS-ACCESS-PIN': process.env.ATLAS_PIN || '' } });
const SUFFIX_MARKET = { KS: 'KR', '': 'US', JP: 'JP', HK: 'HK', CH: 'CN', TT: 'TW' };
const MARKET_CCY = { KR: 'KRW', US: 'USD', JP: 'JPY', HK: 'HKD', CN: 'CNY', TW: 'TWD' };
const MARKET_EX = { KR: 'KRX', JP: 'TSE', HK: 'HKEX', TW: 'TWSE' };
const SNAP_MARKET = { KR: 'KR', US: 'US', JP: 'JP', HK: 'CN', CN: 'CN', TW: 'TW' };
let masterCache = { at: 0, list: null };
const snapCache = {};

// 종목 마스터: ATLAS 공개 화면의 종목표(국내 701 + 해외). 같은 종목이 여러 섹터에 있으면 하나로
export function parseAtlasMaster(html) {
  const seen = new Map();
  const re = /\{"ticker":"[^{}]*?"sec1":"[^"]*"[^{}]*?\}/g;
  for (const raw of html.match(re) || []) {
    let o; try { o = JSON.parse(raw); } catch { continue; }
    const t = String(o.ticker || '').trim();
    const m = t.match(/^(\S+)(?:\s+([A-Z]{2})\s+Equity)?$/i);
    if (!m) continue;
    const market = SUFFIX_MARKET[(m[2] || '').toUpperCase()];
    if (!market) continue;
    const key = market + ':' + m[1];
    if (seen.has(key)) continue;
    seen.set(key, { code: m[1], name: o.name || m[1], en: o.en || '', market, currency: MARKET_CCY[market], exchange: MARKET_EX[market] || '미확인', sector: o.sec1 || '' });
  }
  return [...seen.values()];
}
export async function loadMaster() {
  if (masterCache.list && Date.now() - masterCache.at < 6 * 3600e3) return masterCache.list;
  try {
    const r = await fetch(ATLAS + '/', { headers: { 'User-Agent': 'beaverlog-calls' } });
    if (r.ok) { const list = parseAtlasMaster(await r.text()); if (list.length > 100) masterCache = { at: Date.now(), list }; }
  } catch { /* 직전 캐시 유지 */ }
  return masterCache.list || [];
}
async function loadSnap(market) {
  const sm = SNAP_MARKET[market];
  if (!process.env.ATLAS_PIN || !sm) return null;
  const c = snapCache[sm];
  if (c && Date.now() - c.at < 30 * 60e3) return c.map;
  try {
    const j = await (await fetch(`${ATLAS}/api/atlas/snap?market=${sm}`, atlasH())).json();
    const map = new Map((j.rows || []).map((x) => [x.sy, x]));
    snapCache[sm] = { at: Date.now(), map };
    return map;
  } catch { return c ? c.map : null; }
}
export function searchMaster(list, q, limit = 12) {
  const k = String(q || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!k) return [];
  const norm = (x) => String(x || '').toUpperCase().replace(/\s+/g, '');
  const score = (s) => {
    const c = norm(s.code), n = norm(s.name), e = norm(s.en);
    if (c === k || n === k || e === k) return 0;
    if (c.startsWith(k) || n.startsWith(k) || e.startsWith(k)) return 1;
    if (n.includes(k) || e.includes(k) || c.includes(k)) return 2;
    return 9;
  };
  return list.map((s) => [score(s), s]).filter(([v]) => v < 9).sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name, 'ko')).slice(0, limit).map(([, s]) => s);
}
// 검색 결과에 ATLAS 시세(거래소·통화·최근 종가) 보강. PIN이 없으면 마스터 값만
async function enrich(sec) {
  const map = await loadSnap(sec.market);
  const row = map && map.get(sec.code);
  if (!row) return { ...sec, quote: null };
  const ymd = String(row.d);
  return { ...sec, exchange: row.ex || sec.exchange, currency: row.cu || sec.currency,
    quote: { price: row.c, chg1d: row.r ? row.r[0] : null, asOf: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)} 종가`, source: 'ATLAS(KIS) 스냅샷' } };
}

// 가격: ATLAS 수급 API 일봉(시가·종가) — 국내 ATLAS 유니버스만, ATLAS_PIN 있을 때만
async function loadKrDaily(codes) {
  const px = {};
  await Promise.all([...new Set(codes)].map(async (c) => {
    try {
      const j = await (await fetch(`${ATLAS}/api/u/flow/stock?sym=${c}`, atlasH())).json();
      px[c] = (j.daily || []).map((r) => ({ d: String(r[0]), o: r[4], c: r[7] }));
    } catch { px[c] = []; }
  }));
  return px;
}
async function loadPrices() {
  if (!process.env.ATLAS_PIN) return null;
  const px = await loadKrDaily(UNIVERSE.map((s) => s.code));
  let index = [];
  try {
    const j = await (await fetch(`${ATLAS}/api/u/flow/market?mk=KSP`, atlasH())).json();
    index = (j.rows || []).map((r) => ({ d: String(r[0]), c: r[4] })); // 시가 없음 → 엔진이 전일 종가 기준 처리
  } catch { index = []; }
  return { px, index, source: 'ATLAS 수급 API 일봉(KIS) · KOSPI 종가' };
}

// 종목콜·롱숏콜 성과 (국내 종목만 가격 연결, 해외는 미산출)
async function ideaPerf(ideas) {
  if (!process.env.ATLAS_PIN) return { status: 'no_source', note: '가격 출처 미연결(ATLAS_PIN 미설정) · 성과 미산출', byId: {} };
  const codes = [];
  for (const c of ideas) for (const s of c.securities || []) if (s.market === 'KR') codes.push(s.code);
  const px = codes.length ? await loadKrDaily(codes) : {};
  const byId = {};
  for (const c of ideas) {
    const p = c.payload;
    const h = HORIZONS[p.horizon];
    const marks = [...new Set([...CHECKPOINTS, h])].sort((a, b) => a - b);
    if (c.kind === 'alpha' && p.direction !== 'WATCH') {
      const s = p.security;
      byId[c.id] = s.market === 'KR' ? { ...directionalPerf({ confirmedAt: c.confirmedAt, direction: p.direction }, px[s.code], marks), horizonDays: h } : { status: 'no_market', note: '해외 종목 일봉 미연결' };
    } else if (c.kind === 'pair') {
      byId[c.id] = p.long.market === 'KR' && p.short.market === 'KR'
        ? { ...pairPerf({ confirmedAt: c.confirmedAt, long: p.long, short: p.short }, px[p.long.code], px[p.short.code], marks), horizonDays: h }
        : { status: 'no_market', note: '해외 종목 일봉 미연결' };
    }
  }
  return { status: 'ok', source: 'ATLAS 수급 API 일봉(KIS) · 국내만', byId };
}

function cleanSec(x) {
  if (!x || typeof x !== 'object') return null;
  const t = (v, n = 40) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  return { code: t(x.code, 20), name: t(x.name, 60), market: t(x.market, 4), exchange: t(x.exchange, 12) || '미확인', currency: t(x.currency, 4), verified: x.verified === true };
}
// 클라이언트가 보낸 종목은 서버 마스터와 다시 대조 (잘못된 자동 매핑 방지)
async function verifySecs(secs) {
  const list = await loadMaster();
  const out = [];
  for (const s of secs) {
    if (!s) { out.push(null); continue; }
    const m = list.find((x) => x.market === s.market && x.code === s.code);
    if (m) { const e = await enrich(m); out.push({ code: e.code, name: e.name, market: e.market, exchange: e.exchange, currency: e.currency, verified: true }); }
    else out.push({ ...s, verified: false, exchange: s.exchange || '미확인' }); // 수동 등록 → 검증 대기
  }
  return out;
}
function cleanIdea(kind, b) {
  const t = (v, n = 2000) => (typeof v === 'string' ? v.slice(0, n) : '');
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const base = { delivery: b.delivery, tags: Array.isArray(b.tags) ? b.tags.slice(0, 5).map(String) : [], theme: t(b.theme, 60) };
  if (base.tags.indexOf(THEME_TAG) < 0) base.theme = '';
  if (kind === 'alpha') {
    const ref = b.ref && b.ref.price != null && b.ref.price !== '' ? { price: num(b.ref.price), mode: b.ref.mode === 'auto' ? 'auto' : 'manual', asOf: t(b.ref.asOf, 40), source: t(b.ref.source, 80) } : null;
    return { ...base, security: cleanSec(b.security), direction: b.direction, horizon: b.horizon, conviction: b.conviction, thesis: t(b.thesis), diff: t(b.diff), catalyst: t(b.catalyst), invalidation: t(b.invalidation), ref, target: num(b.target) };
  }
  if (kind === 'pair') return { ...base, long: cleanSec(b.long), short: cleanSec(b.short), horizon: b.horizon, conviction: b.conviction, thesis: t(b.thesis), catalyst: t(b.catalyst), invalidation: t(b.invalidation) };
  return { delivery: b.delivery, security: cleanSec(b.security), changePct: num(b.changePct), relPct: num(b.relPct), changeMode: b.changeMode === 'auto' ? 'auto' : 'manual', asOf: t(b.asOf, 40), facts: t(b.facts), inference: t(b.inference), judgment: t(b.judgment), response: b.response, extra: t(b.extra), tags: [] };
}

export async function handleWc(req, res) {
  const action = String(req.query.wc || '');
  try {
    if (req.method === 'GET' && action === 'state') {
      const a = authorize(req, STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      await ensureWcTable();
      const rows = await sql`SELECT * FROM weight_calls ORDER BY approved_at ASC, id ASC LIMIT 500`;
      const calls = rows.map(rowToCall);
      const last = [...calls].reverse().find((c) => (c.status === 'approved' || c.status === 'partial') && !c.excluded) || null;
      let perf = { status: 'no_calls' };
      if (req.query.perf === '1' && calls.some((c) => !c.excluded && c.status !== 'processing')) {
        const prices = await loadPrices();
        if (!prices) perf = { status: 'no_source', note: '가격 출처 미연결(ATLAS_PIN 미설정) · 성과 미산출' };
        else perf = { ...computeWeightPerf(calls.filter((c) => c.status !== 'failed' && c.status !== 'processing' && !c.excluded), prices.px, prices.index), source: prices.source };
      }
      await ensureIdeaTable();
      const irows = await sql`SELECT * FROM idea_calls ORDER BY confirmed_at DESC, id DESC LIMIT 500`;
      const ideas = irows.map(rowToIdea);
      let ideaPerfOut = { status: 'not_requested', byId: {} };
      if (req.query.perf === '1') ideaPerfOut = await ideaPerf(ideas.filter((x) => !x.excluded && x.status === 'confirmed'));
      return res.status(200).json({ ok: true, sector: SECTOR, universe: UNIVERSE, bm: bmWeights(), last, history: calls.slice().reverse(), perf,
        ideas, ideaPerf: ideaPerfOut, priceSource: Boolean(process.env.ATLAS_PIN) });
    }

    if (req.method === 'GET' && (action === 'search' || action === 'quote')) {
      const a = authorize(req, STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const list = await loadMaster();
      if (action === 'search') {
        const hits = searchMaster(list, req.query.q);
        const out = await Promise.all(hits.map(enrich));
        return res.status(200).json({ ok: true, results: out, master: list.length ? `ATLAS 종목표 ${list.length}종목` : 'ATLAS 종목표 응답 없음' });
      }
      const m = list.find((x) => x.market === String(req.query.m || '') && x.code === String(req.query.c || ''));
      return res.status(200).json({ ok: true, security: m ? await enrich(m) : null });
    }

    if (req.method === 'POST' && (action === 'ipreview' || action === 'iconfirm')) {
      const a = authorize(req, action === 'iconfirm' ? APPROVE_MAX_AGE : STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      if (a.via !== 'telegram' && action === 'iconfirm') return res.status(403).json({ ok: false, error: '확정은 텔레그램 미니앱에서만' });
      const b = parseBody(req);
      const kind = String(b.kind || '');
      if (!IDEA_KINDS[kind]) return res.status(400).json({ ok: false, errors: ['콜 종류 오류'] });
      await ensureIdeaTable();
      const uid = String(b.uid || '');
      if (action === 'iconfirm') {
        if (!/^[A-Za-z0-9_-]{12,64}$/.test(uid)) return res.status(400).json({ ok: false, error: 'uid 형식 오류' });
        const ex = await sql`SELECT * FROM idea_calls WHERE uid = ${uid}`;
        if (ex.length) return res.status(200).json({ ok: true, duplicate: true, call: rowToIdea(ex[0]) });
      }
      const input = cleanIdea(kind, b.input || {});
      const v = validateIdea(kind, input);
      if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });
      const keys = kind === 'pair' ? ['long', 'short'] : ['security'];
      const ver = await verifySecs(keys.map((k) => input[k]));
      keys.forEach((k, i) => { input[k] = ver[i]; });
      const text = buildIdeaText(kind, input, { dateLabel: kstLabel().slice(0, 10) });
      if (action === 'ipreview') return res.status(200).json({ ok: true, text, securities: ver });

      const steps = { archive: false, ownerDm: input.delivery === 'manager' ? false : 'skipped', manager: 'not_connected', perf: kind === 'price' || (kind === 'alpha' && input.direction === 'WATCH') ? 'excluded' : 'registered' };
      const ins = await sql`
        INSERT INTO idea_calls (uid, kind, status, delivery, payload, tags, primary_tag, securities, text)
        VALUES (${uid}, ${kind}, 'processing', ${input.delivery}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify(input.tags || [])}::jsonb,
                ${(input.tags || [])[0] || null}, ${JSON.stringify(ver)}::jsonb, ${text})
        ON CONFLICT (uid) DO NOTHING RETURNING id`;
      if (!ins.length) {
        const ex = await sql`SELECT * FROM idea_calls WHERE uid = ${uid}`;
        return res.status(200).json({ ok: true, duplicate: true, call: rowToIdea(ex[0]) });
      }
      const id = ins[0].id;
      const label = IDEA_KINDS[kind];
      try {
        await sql`
          INSERT INTO journal_posts (tg_msg_id, title, body, category, is_private, attachments, posted_at)
          VALUES (${'ic:' + id}, ${`${label} #${id}`}, ${text}, '콜', true, '[]'::jsonb, now())
          ON CONFLICT (tg_msg_id) DO NOTHING`;
        steps.archive = true;
      } catch (e) { console.error('idea archive', e); }
      if (input.delivery === 'manager') {
        const owner = (process.env.OWNER_CHAT_ID || '').trim();
        let ok = true;
        for (const part of splitText(`#콜 ${label} #${id} · 매니저 전달용 초안\n${text}`)) {
          const j = await tg('sendMessage', { chat_id: owner, text: part, disable_web_page_preview: true });
          ok = ok && Boolean(j.ok);
        }
        steps.ownerDm = ok;
      }
      const okAll = steps.archive && steps.ownerDm !== false;
      await sql`UPDATE idea_calls SET status = ${okAll ? 'confirmed' : 'partial'}, steps = ${JSON.stringify(steps)}::jsonb WHERE id = ${id}`;
      const rows = await sql`SELECT * FROM idea_calls WHERE id = ${id}`;
      return res.status(200).json({ ok: true, call: rowToIdea(rows[0]) });
    }

    // 테스트 기록 제외 표시/해제 (삭제 아님). 주인 미니앱에서만
    if (req.method === 'POST' && action === 'mark') {
      const a = authorize(req, APPROVE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      if (a.via !== 'telegram') return res.status(403).json({ ok: false, error: '미니앱에서만' });
      const b = parseBody(req);
      const id = Number(b.id), flag = b.excluded === true;
      if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'id 오류' });
      await ensureWcTable(); await ensureIdeaTable();
      const r = b.table === 'weight'
        ? await sql`UPDATE weight_calls SET excluded = ${flag} WHERE id = ${id} RETURNING id`
        : await sql`UPDATE idea_calls SET excluded = ${flag} WHERE id = ${id} RETURNING id`;
      if (!r.length) return res.status(404).json({ ok: false, error: '기록 없음' });
      return res.status(200).json({ ok: true, id, excluded: flag });
    }

    if (req.method === 'POST' && (action === 'preview' || action === 'approve')) {
      const a = authorize(req, action === 'approve' ? APPROVE_MAX_AGE : STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      if (a.via !== 'telegram' && action === 'approve') return res.status(403).json({ ok: false, error: '승인은 텔레그램 미니앱에서만' });
      const b = parseBody(req);
      await ensureWcTable();
      // 같은 승인 키로 재시도(응답 유실 등) → 검증보다 먼저 기존 결과 반환, 중복 발송 없음
      const uid = String(b.uid || '');
      if (action === 'approve') {
        if (!/^[A-Za-z0-9_-]{12,64}$/.test(uid)) return res.status(400).json({ ok: false, error: 'uid 형식 오류' });
        const ex = await sql`SELECT * FROM weight_calls WHERE uid = ${uid}`;
        if (ex.length) return res.status(200).json({ ok: true, duplicate: true, call: rowToCall(ex[0]) });
      }
      const prev = await lastApproved();
      const input = cleanInput(b);
      const v = validateCall(input, prev);
      if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });
      if (b.prevId !== undefined && (prev ? prev.id : null) !== (b.prevId ?? null)) {
        return res.status(409).json({ ok: false, error: '그 사이 다른 비중콜이 승인됐습니다. 미니앱을 다시 열어주세요' });
      }
      const text = buildCallText(input, prev, { dateLabel: kstLabel().slice(0, 10) });
      if (action === 'preview') return res.status(200).json({ ok: true, text, changed: v.changed });

      const ins = await sql`
        INSERT INTO weight_calls (uid, sector, status, sector_view, top_pick, universe, universe_ver, prev_id, prev_target, target, bm, reasons, comment, text)
        VALUES (${uid}, ${SECTOR}, 'processing', ${input.sectorView}, ${input.topPick}, ${JSON.stringify(UNIVERSE)}::jsonb, ${UNIVERSE_VERSION},
                ${prev ? prev.id : null}, ${prev ? JSON.stringify(prev.target) : null}::jsonb, ${JSON.stringify(input.target)}::jsonb,
                ${JSON.stringify(bmWeights())}::jsonb, ${JSON.stringify(input.reasons)}::jsonb, ${input.comment || null}, ${text})
        ON CONFLICT (uid) DO NOTHING RETURNING id`;
      if (!ins.length) {
        const ex = await sql`SELECT * FROM weight_calls WHERE uid = ${uid}`;
        return res.status(200).json({ ok: true, duplicate: true, call: rowToCall(ex[0]) });
      }
      const id = ins[0].id;
      const owner = (process.env.OWNER_CHAT_ID || '').trim();
      const steps = { ownerDm: false, archive: false, perf: 'registered', manager: 'not_connected' };
      // 1) 본인 DM (매니저 전송은 미연결 — 대상·승인 확정 후 별도 구현)
      let dmOk = true;
      for (const part of splitText(`#콜 비중콜 #${id}\n${text}`)) {
        const j = await tg('sendMessage', { chat_id: owner, text: part, disable_web_page_preview: true });
        dmOk = dmOk && Boolean(j.ok);
      }
      steps.ownerDm = dmOk;
      // 2) 비버의 아카이브 콜 · 비공개
      try {
        const title = `비중콜 | ${SECTOR} #${id}`;
        await sql`
          INSERT INTO journal_posts (tg_msg_id, title, body, category, is_private, attachments, posted_at)
          VALUES (${'wc:' + id}, ${title}, ${text}, '콜', true, '[]'::jsonb, now())
          ON CONFLICT (tg_msg_id) DO NOTHING`;
        steps.archive = true;
      } catch (e) { console.error('wc archive', e); }
      const status = steps.ownerDm && steps.archive ? 'approved' : 'partial';
      await sql`UPDATE weight_calls SET status = ${status}, steps = ${JSON.stringify(steps)}::jsonb WHERE id = ${id}`;
      const rows = await sql`SELECT * FROM weight_calls WHERE id = ${id}`;
      return res.status(200).json({ ok: true, call: rowToCall(rows[0]) });
    }
    return res.status(404).json({ ok: false, error: 'unknown wc action' });
  } catch (e) {
    console.error('wc', e);
    return res.status(500).json({ ok: false, error: 'server error' });
  }
}
