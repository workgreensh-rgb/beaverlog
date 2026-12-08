// 비중콜 Telegram Mini App 서버 로직 (api/draft.js 의 ?wc= 경로에서 호출)
// Vercel Hobby 함수 12개 한도 때문에 새 함수를 만들지 않고 draft.js에 붙인다.
import crypto from 'node:crypto';
import { sql, tg, splitText } from './_draft.js';
import { UNIVERSE, UNIVERSE_VERSION, SECTOR, validateCall, buildCallText, bmWeights, computeWeightPerf } from '../wc-core.js';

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
}

const rowToCall = (r) => r && ({
  id: r.id, sectorView: r.sector_view, topPick: r.top_pick, target: r.target, prevTarget: r.prev_target,
  reasons: r.reasons, comment: r.comment, text: r.text, steps: r.steps, status: r.status,
  approvedAt: new Date(r.approved_at).toISOString(),
});

async function lastApproved() {
  const rows = await sql`SELECT * FROM weight_calls WHERE status IN ('approved','partial') ORDER BY approved_at DESC, id DESC LIMIT 1`;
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

// 가격: ATLAS 수급 API의 일봉(시가·종가)과 KOSPI 지수. ATLAS_PIN 환경변수가 있을 때만.
async function loadPrices() {
  const pin = process.env.ATLAS_PIN;
  if (!pin) return null;
  const base = 'https://atlas-market-kis.pages.dev';
  const H = { headers: { 'X-ATLAS-ACCESS-PIN': pin } };
  const px = {};
  await Promise.all(UNIVERSE.map(async (s) => {
    try {
      const j = await (await fetch(`${base}/api/u/flow/stock?sym=${s.code}`, H)).json();
      px[s.code] = (j.daily || []).map((r) => ({ d: String(r[0]), o: r[4], c: r[7] }));
    } catch { px[s.code] = []; }
  }));
  let index = [];
  try {
    const j = await (await fetch(`${base}/api/u/flow/market?mk=KSP`, H)).json();
    index = (j.rows || []).map((r) => ({ d: String(r[0]), c: r[4] })); // 시가 없음 → 엔진이 전일 종가 기준 처리
  } catch { index = []; }
  return { px, index, source: 'ATLAS 수급 API 일봉(KIS) · KOSPI 종가' };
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
      const last = [...calls].reverse().find((c) => c.status === 'approved' || c.status === 'partial') || null;
      let perf = { status: 'no_calls' };
      if (req.query.perf === '1' && calls.length) {
        const prices = await loadPrices();
        if (!prices) perf = { status: 'no_source', note: '가격 출처 미연결(ATLAS_PIN 미설정) · 성과 미산출' };
        else perf = { ...computeWeightPerf(calls.filter((c) => c.status !== 'failed'), prices.px, prices.index), source: prices.source };
      }
      return res.status(200).json({ ok: true, sector: SECTOR, universe: UNIVERSE, bm: bmWeights(), last, history: calls.slice().reverse(), perf });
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
