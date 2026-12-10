// 실전 매매일지 미니앱(/wt) 서버 로직 — api/draft.js 의 ?wt= 경로에서 호출 (새 서버 함수 없음, Vercel Hobby 12개 유지)
//   GET  ?wt=state[&k=<기록 키>]   작성 대기(자동 체결·유형 미작성) / 최근 기록 / 증권사별 성과 요약 / 대상 기록
//   GET  ?wt=search&q=             국내 종목 검색 (ATLAS 종목표)
//   POST ?wt=note  {key,type,reason}         기존 기록(삼성 자동 체결 등)에 유형·사유 반영 — 새 행 만들지 않음
//   POST ?wt=add   {uid,input}               수기 체결 저장 (교보 기본). 같은 uid 재전송은 기존 결과 반환
//   POST ?wt=edit  {key,input}               수기 기록 정정 (종목·수량·단가·체결일·증권사·유형·사유) — 같은 행 UPDATE
// 인증: Telegram initData 서명 + OWNER_CHAT_ID (비중콜 미니앱과 동일). 기록은 모두 비공개 매매일지.
import { sql } from './_draft.js';
import { verifyInitData, loadMaster, searchMaster } from './_wc.js';
import { groupKeyFromBody, groupTotals } from './_tradegroup.js';
import { computePerformance } from './_perf.js';
import { loadFx } from './_perfhandler.js';
import { validateNote, validateManual, buildManualPost, postedAtFor, applyNote, applyManualEdit, parseTradePost, brokerOf, tradeAmount, kstToday, BROKERS, TRADE_TYPES } from '../wt-core.js';

const STATE_MAX_AGE = 24 * 3600;
const WRITE_MAX_AGE = 6 * 3600;

function authorize(req, maxAge) {
  const owner = (process.env.OWNER_CHAT_ID || '').trim();
  const init = req.headers['x-tg-init-data'];
  if (!init) return { ok: false, code: 401, error: '인증 필요' };
  const v = verifyInitData(String(init), process.env.TG_TOKEN, maxAge);
  if (!v.ok) return { ok: false, code: 401, error: v.error };
  if (!owner || String(v.user.id) !== owner) return { ok: false, code: 403, error: '권한 없음' };
  return { ok: true };
}
function parseBody(req) {
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b;
}
const stampKST = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

async function loadTradeRows(days = 400) {
  return sql`
    SELECT id, tg_msg_id, title, body, posted_at, updated_at FROM journal_posts
    WHERE category = '매매일지' AND posted_at > now() - make_interval(days => ${days})
    ORDER BY posted_at ASC, id ASC`;
}

// 분할 체결 묶음([묶음])은 한 건으로. 유형·사유는 묶음의 첫 기록에 저장된다 (기존 답장 방식과 동일)
export function groupRows(rows) {
  const out = [];
  const byKey = new Map();
  for (const r of rows) {
    const g = groupKeyFromBody(r.body);
    if (g) {
      if (!byKey.has(g)) { const e = { rows: [] }; byKey.set(g, e); out.push(e); }
      byKey.get(g).rows.push(r);
    } else out.push({ rows: [r] });
  }
  return out.map(({ rows: rs }) => toRecord(rs));
}
export function toRecord(rs) {
  const first = rs[0];
  const p = parseTradePost(first);
  if (rs.length > 1) {
    const t = groupTotals(rs);
    if (t) { p.qty = t.qty; p.price = Math.round(t.price * 10000) / 10000; }
  }
  return { key: first.tg_msg_id, ...p, fills: rs.length, amount: tradeAmount(p.qty, p.price), postedAt: new Date(rs.at(-1).posted_at).toISOString(), auto: String(first.tg_msg_id || '').startsWith('trade:') };
}

async function findTarget(key) {
  const rows = await sql`SELECT id, tg_msg_id, title, body, posted_at, updated_at FROM journal_posts WHERE tg_msg_id = ${key} AND category = '매매일지'`;
  if (!rows.length) return null;
  const g = groupKeyFromBody(rows[0].body);
  if (!g) return [rows[0]];
  const grp = await sql`
    SELECT id, tg_msg_id, title, body, posted_at, updated_at FROM journal_posts
    WHERE category = '매매일지' AND body LIKE ${'%[묶음] ' + g + '%'}
    ORDER BY posted_at ASC, id ASC`;
  return grp.length ? grp : [rows[0]];
}

// 증권사별·통합 성과 (실현 거래 기준, 기존 공개 수익률 계산기 재사용). 비공개 미니앱 전용
async function brokerPerf(rows) {
  const posts = rows.map((r) => ({ ...r, broker: brokerOf(r) }));
  const needs = new Set();
  computePerformance(posts, (cur, date) => { if (cur !== 'KRW') needs.add(`${cur}|${date}`); return 1; });
  let fx = new Map();
  if (needs.size) { try { fx = await loadFx(needs); } catch { fx = new Map(); } }
  const fxf = (cur, date) => (cur === 'KRW' ? 1 : fx.get(`${cur}|${date}`) || null);
  const pick = (r) => { const s = r.summary; return { closed: s.closedTrades, open: s.openPositions, cumPct: s.cumulativeReturnPct, winPct: s.winRatePct, avgPct: s.avgReturnPct, avgHold: s.avgHoldDays, fxMissing: s.fxMissing }; };
  const out = { all: pick(computePerformance(posts, fxf)) };
  for (const b of BROKERS) {
    const sub = posts.filter((p) => p.broker === b);
    if (sub.length) out[b] = pick(computePerformance(sub, fxf));
  }
  const unknown = posts.filter((p) => !p.broker);
  if (unknown.length) out['미표기'] = pick(computePerformance(unknown, fxf));
  return out;
}

export async function handleWt(req, res) {
  const action = String(req.query.wt || '');
  try {
    if (req.method === 'GET' && action === 'state') {
      const a = authorize(req, STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const rows = await loadTradeRows();
      const recs = groupRows(rows);
      const cutoff = Date.now() - 30 * 86400e3;
      const pending = recs.filter((r) => !r.mock && !r.type && r.side && new Date(r.postedAt).getTime() > cutoff).reverse().slice(0, 30);
      const recent = recs.slice().reverse().slice(0, 40);
      let target = null;
      if (req.query.k) { const t = await findTarget(String(req.query.k)); target = t ? toRecord(t) : null; }
      let perf = null;
      try { perf = await brokerPerf(rows); } catch (e) { console.error('wt perf', e); }
      return res.status(200).json({ ok: true, today: kstToday(), brokers: BROKERS, types: TRADE_TYPES, pending, recent, target, perf,
        perfBasis: '실현 거래 기준 · 세전·수수료 전 · 이동평균 단가 · 최근 400일 기록 · 모의·[공개제외] 제외' });
    }

    if (req.method === 'GET' && action === 'search') {
      const a = authorize(req, STATE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const list = (await loadMaster()).filter((s) => s.market === 'KR');
      const hits = searchMaster(list, req.query.q, 10).map((s) => ({ code: s.code, name: s.name, sector: s.sector }));
      return res.status(200).json({ ok: true, results: hits, master: list.length ? `ATLAS 국내 종목표 ${list.length}종목` : 'ATLAS 종목표 응답 없음' });
    }

    if (req.method === 'POST' && action === 'note') {
      const a = authorize(req, WRITE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const b = parseBody(req);
      const rows = await findTarget(String(b.key || ''));
      if (!rows) return res.status(404).json({ ok: false, error: '기록 없음' });
      const first = rows[0];
      const side = parseTradePost(first).side;
      const v = validateNote(side, b);
      if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });
      const next = applyNote(first.body, b.type, b.reason);
      await sql`UPDATE journal_posts SET body = ${next}, updated_at = now() WHERE id = ${first.id}`;
      return res.status(200).json({ ok: true, updated: true, record: toRecord([{ ...first, body: next }, ...rows.slice(1)]) });
    }

    // 수기 기록 정정(교보 등): 같은 행 UPDATE — INSERT 없음. 삼성 자동 체결·분할 묶음은 체결 정보 잠금(유형·사유만 note)
    if (req.method === 'POST' && action === 'edit') {
      const a = authorize(req, WRITE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const b = parseBody(req);
      const key = String(b.key || '');
      if (!key.startsWith('wt:')) return res.status(403).json({ ok: false, error: '자동 체결 기록은 체결 정보를 수정할 수 없습니다' });
      const rows = await sql`SELECT id, tg_msg_id, title, body, posted_at, updated_at FROM journal_posts WHERE tg_msg_id = ${key} AND category = '매매일지'`;
      if (!rows.length) return res.status(404).json({ ok: false, error: '기록 없음' });
      const cur = rows[0];
      const p = parseTradePost(cur);
      if (!p.manual || groupKeyFromBody(cur.body) || p.mock) return res.status(403).json({ ok: false, error: '수기 기록만 수정할 수 있습니다' });
      const s = b.input || {};
      const input = {
        broker: s.broker, side: p.side, // 매수·매도는 정정 대상 아님 (기존 값 유지)
        name: typeof s.name === 'string' ? s.name.trim() : '', code: typeof s.code === 'string' && s.code.trim() ? s.code.trim().toUpperCase() : '',
        price: typeof s.price === 'number' ? s.price : Number(s.price), qty: typeof s.qty === 'number' ? s.qty : Number(s.qty), date: s.date, type: s.type, reason: s.reason,
      };
      const v = validateManual(input);
      if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });
      const dateChanged = input.date !== p.date;
      const same = applyManualEdit(cur.body, input);
      if (!dateChanged && same.title === cur.title && same.body === cur.body) {
        return res.status(200).json({ ok: true, unchanged: true, record: toRecord([cur]) }); // 같은 요청 재전송: 변경 없음
      }
      const next = applyManualEdit(cur.body, input, { stamp: stampKST() });
      const postedAt = dateChanged ? postedAtFor(input.date) : cur.posted_at;
      const up = await sql`
        UPDATE journal_posts SET title = ${next.title}, body = ${next.body}, posted_at = ${postedAt}, updated_at = now()
        WHERE id = ${cur.id} AND tg_msg_id = ${key}
        RETURNING id, tg_msg_id, title, body, posted_at, updated_at`;
      if (!up.length) return res.status(409).json({ ok: false, error: '기록이 바뀌었습니다. 다시 열어 주세요' });
      return res.status(200).json({ ok: true, edited: true, record: toRecord(up) });
    }

    if (req.method === 'POST' && action === 'add') {
      const a = authorize(req, WRITE_MAX_AGE);
      if (!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
      const b = parseBody(req);
      const uid = String(b.uid || '');
      if (!/^[A-Za-z0-9_-]{12,64}$/.test(uid)) return res.status(400).json({ ok: false, error: 'uid 형식 오류' });
      const key = 'wt:' + uid;
      const ex = await sql`SELECT id, tg_msg_id, title, body, posted_at FROM journal_posts WHERE tg_msg_id = ${key}`;
      if (ex.length) return res.status(200).json({ ok: true, duplicate: true, record: toRecord(ex) });

      const s = b.input || {};
      const input = {
        broker: s.broker, side: s.side, name: typeof s.name === 'string' ? s.name.trim() : '', code: typeof s.code === 'string' && s.code.trim() ? s.code.trim().toUpperCase() : '',
        price: typeof s.price === 'number' ? s.price : Number(s.price), qty: typeof s.qty === 'number' ? s.qty : Number(s.qty), date: s.date, type: s.type, reason: s.reason,
      };
      const v = validateManual(input);
      if (!v.ok) return res.status(400).json({ ok: false, errors: v.errors });

      // 기존 자동 체결 기록 업데이트 우선: 삼성 체결을 수기로 다시 넣으면 같은 날·같은 방향·종목·수량·단가의 자동 기록에 유형·사유만 반영
      if (input.broker === '삼성') {
        const cands = await sql`
          SELECT id, tg_msg_id, title, body, posted_at, updated_at FROM journal_posts
          WHERE category = '매매일지' AND tg_msg_id LIKE 'trade:%'
            AND (posted_at AT TIME ZONE 'Asia/Seoul')::date = ${input.date}::date
          ORDER BY posted_at ASC, id ASC`;
        for (const rec of groupRows(cands)) {
          const same = !rec.mock && rec.side === input.side && rec.qty === input.qty && Number(rec.price) === input.price
            && (input.code ? rec.code === input.code : rec.name === input.name);
          if (!same) continue;
          const rows = await findTarget(rec.key);
          const next = applyNote(rows[0].body, input.type, input.reason);
          await sql`UPDATE journal_posts SET body = ${next}, updated_at = now() WHERE id = ${rows[0].id}`;
          return res.status(200).json({ ok: true, merged: true, record: toRecord([{ ...rows[0], body: next }, ...rows.slice(1)]) });
        }
      }

      const { title, body } = buildManualPost(input, { stamp: stampKST() });
      const postedAt = postedAtFor(input.date);
      const ins = await sql`
        INSERT INTO journal_posts (tg_msg_id, title, body, category, is_private, attachments, posted_at)
        VALUES (${key}, ${title}, ${body}, '매매일지', true, '[]'::jsonb, ${postedAt})
        ON CONFLICT (tg_msg_id) DO NOTHING
        RETURNING id, tg_msg_id, title, body, posted_at`;
      if (!ins.length) {
        const again = await sql`SELECT id, tg_msg_id, title, body, posted_at FROM journal_posts WHERE tg_msg_id = ${key}`;
        return res.status(200).json({ ok: true, duplicate: true, record: toRecord(again) });
      }
      return res.status(200).json({ ok: true, created: true, record: toRecord(ins) });
    }

    return res.status(400).json({ ok: false, error: 'unknown action' });
  } catch (e) {
    console.error('wt', e);
    return res.status(500).json({ ok: false, error: '서버 오류' });
  }
}
