// 체결 문자 → 매매일지 → 공개 수익률 종단 테스트: 실제 trade.js·posts.js 핸들러 + 임시 Postgres(PGlite) + 가짜 Telegram·ATLAS·시세
// 실행 준비: npm i --no-save @electric-sql/pglite   (없으면 건너뜀). 문자·수치는 모두 가상
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgresql://u:p@ep-test.local.neon.tech/db';
process.env.TG_TOKEN = '999:TEST';
process.env.OWNER_CHAT_ID = '1';
process.env.VIEW_KEY = 'view';
process.env.TRADE_KEY = 'trade';

let PGlite = null;
try { ({ PGlite } = await import('@electric-sql/pglite')); } catch {}
const e2e = { skip: PGlite ? false : 'PGlite 미설치' };

const TEXT_OIDS = [16, 20, 21, 23, 25, 114, 3802, 700, 701, 1043, 1082, 1114, 1184, 1700];
const raw = Object.fromEntries(TEXT_OIDS.map((o) => [o, (v) => (v === null ? null : String(v))]));
let db, trade, posts, tg = [];

if (PGlite) {
  db = new PGlite();
  await db.exec(`CREATE TABLE journal_posts (id serial PRIMARY KEY, tg_msg_id text UNIQUE, title text, body text, category text,
    is_private boolean DEFAULT false, attachments jsonb DEFAULT '[]', likes int DEFAULT 0, posted_at timestamptz, updated_at timestamptz DEFAULT now());
    CREATE TABLE journal_comments (id serial PRIMARY KEY, post_id int, nickname text, body text, created_at timestamptz DEFAULT now());`);
  globalThis.fetch = async (url, opt = {}) => {
    url = String(url);
    if (url.includes('neon.tech')) {
      const q = JSON.parse(opt.body);
      try {
        const r = await db.query(q.query, q.params, { rowMode: 'array', parsers: raw, serializers: raw });
        return new Response(JSON.stringify({ fields: r.fields, rows: r.rows, command: 'X', rowCount: r.rows.length }), { status: 200 });
      } catch (e) { return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400 }); }
    }
    if (url.startsWith('https://api.telegram.org/')) { tg.push(JSON.parse(opt.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 7000 + tg.length } })); }
    if (url.startsWith('https://atlas-market-kis.pages.dev/')) {
      const rows = Array.from({ length: 120 }, (_, i) => `{"ticker":"9${String(i).padStart(5, '0')} KS Equity","name":"가상${i}","en":"v","sec1":"기타","sec2":""}`);
      rows.push('{"ticker":"999991 KS Equity","name":"TIGER 미국S&P500","en":"v","sec1":"해외지수 ETF","sec2":""}');
      return new Response(rows.join(','));
    }
    if (url.startsWith('https://beavermotu.vercel.app/')) return new Response(JSON.stringify({ list: [{ sym: '999991', price: 15480 }] }));
    if (url.startsWith('https://api.frankfurter.app/')) return new Response(JSON.stringify({ rates: { KRW: 1400 } }));
    throw new Error('unexpected fetch ' + url);
  };
  trade = (await import('../api/trade.js')).default;
  posts = (await import('../api/posts.js')).default;
}
async function run(handler, req) {
  const out = { code: 200, headers: {} };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; }, end() { return this; }, setHeader(k, v) { out.headers[k] = v; } };
  await handler({ method: 'GET', query: {}, headers: {}, ...req }, res);
  return out;
}
const sms = (side, name, tail) => `[Web발신]\n[삼성증권] ${side}체결\n${name}\n${tail}`;

test('국내 상장 S&P500 ETF 문자: 원화·정상 종목명으로 저장', e2e, async () => {
  const r = await run(trade, { method: 'POST', body: { key: 'trade', text: sms('매수', 'TIGER 미국S&P500', '10주 15,000원') } });
  assert.equal(r.code, 200);
  assert.deepEqual([r.body.parsed.currency, r.body.parsed.symbol], ['KRW', 'TIGER 미국S&P500']);
  const row = (await db.query("SELECT title, body FROM journal_posts ORDER BY id DESC LIMIT 1")).rows[0];
  assert.equal(row.title, '매수 TIGER 미국S&P500 10주 @15000');
  assert.match(row.body, /^\[통화\] KRW$/m);
});

test('60초 안 같은 문자: 버리지 않고 중복 의심으로 저장, 알림에 경고, 성과·묶음 제외', e2e, async () => {
  const text = sms('매수', '가상전자', '10주 1,000원');
  const a = await run(trade, { method: 'POST', body: { key: 'trade', text } });
  tg = [];
  const b = await run(trade, { method: 'POST', body: { key: 'trade', text } });
  assert.equal(a.body.duplicate, undefined);
  assert.equal(b.body.duplicate, true);
  const rows = (await db.query("SELECT body FROM journal_posts WHERE title = '매수 가상전자 10주 @1000' ORDER BY id")).rows;
  assert.equal(rows.length, 2);
  assert.match(rows[1].body, /^\[중복의심\]/m);
  assert.doesNotMatch(rows[1].body, /^\[묶음\]/m);
  assert.match(tg[0].text, /중복 의심/);
});

test('공개 수익률: 확인 필요 목록은 주인장 키가 있을 때만, 국내 ETF는 코드로 현재가 평가', e2e, async () => {
  const pub = await run(posts, { query: { view: 'performance' } });
  assert.equal(pub.code, 200);
  assert.equal(pub.body.issues, undefined);
  assert.equal(pub.body.owner, false);
  const own = await run(posts, { query: { view: 'performance', key: 'view' } });
  assert.equal(own.body.owner, true);
  assert.equal(own.headers['Cache-Control'], 'private, no-store');
  assert.ok(own.body.issues.some((i) => i.type === 'duplicate' && i.name === '가상전자'));
  const etf = own.body.open.find((o) => o.name === 'TIGER 미국S&P500');
  assert.deepEqual([etf.currency, etf.code, etf.evalPct], ['KRW', '999991', 3.2]);
  assert.equal(own.body.open.filter((o) => o.name === '가상전자').length, 1);
  // 공개 응답에도 수량·금액은 없다
  assert.doesNotMatch(JSON.stringify(pub.body), /"qty"|"amount"|원문/);
});
