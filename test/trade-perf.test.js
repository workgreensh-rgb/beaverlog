// 체결 문자 → 매매일지 → 공개 수익률 종단 테스트: 실제 trade.js·posts.js 핸들러 + 임시 Postgres(PGlite) + 가짜 Telegram·ATLAS·시세
// 실행 준비: npm i --no-save @electric-sql/pglite   (없으면 건너뜀). 문자·수치는 모두 가상
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgresql://u:p@ep-test.local.neon.tech/db';
process.env.TG_TOKEN = '999:TEST';
process.env.OWNER_CHAT_ID = '1';
process.env.VIEW_KEY = 'view';
process.env.TRADE_KEY = 'trade';
process.env.ATLAS_PIN = 'pin';
let atlasCalls = 0;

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
    if (url.startsWith('https://atlas-market-kis.pages.dev/api/')) {
      atlasCalls++;
      assert.equal(opt.headers['X-ATLAS-ACCESS-PIN'], 'pin');
      if (url.includes('/api/u/flow/market?mk=KSP')) return new Response(JSON.stringify({ rows: [[20261130, 0, 0, 0, 4000], [20261201, 0, 0, 0, 4040], [20261202, 0, 0, 0, 3960]] }));
      if (url.includes('/api/u/val/spxd')) return new Response(JSON.stringify({ ok: true, rows: [[20261201, 6800], [20261202, 6868]] }));
      if (url.includes('/api/u/list?market=KR')) return new Response(JSON.stringify({ rows: [{ id: 11, symbol: '999991', name: 'TIGER 미국S&P500', exchange: 'KRX' }, { id: 12, symbol: '999992', name: 'TIGER 미국S&P500선물' }] }));
      if (url.includes('/api/u/list?market=')) return new Response(JSON.stringify({ rows: [] }));
      if (url.includes('/api/u/px?id=11')) return new Response(JSON.stringify({ rows: [{ d: 20261202, c: 15500 }, { d: 20261201, c: 15000 }] }));
      throw new Error('unexpected atlas ' + url);
    }
    if (url.startsWith('https://atlas-market-kis.pages.dev/')) {
      const rows = Array.from({ length: 120 }, (_, i) => `{"ticker":"9${String(i).padStart(5, '0')} KS Equity","name":"가상${i}","en":"v","sec1":"기타","sec2":""}`);
      rows.push('{"ticker":"999991 KS Equity","name":"TIGER 미국S&P500","en":"v","sec1":"해외지수 ETF","sec2":""}');
      return new Response(rows.join(','));
    }
    if (url.startsWith('https://beavermotu.vercel.app/')) return new Response(JSON.stringify({ list: [{ sym: '999991', price: 15480 }] }));
    if (url.startsWith('https://api.frankfurter.app/') && url.includes('..')) return new Response(JSON.stringify({ rates: { '2026-12-01': { KRW: 1400 } } }));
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

test('시장 시세: 주인장만, 정확히 같은 종목만 연결, 하루 1회 저장 후 재사용', e2e, async () => {
  atlasCalls = 0;
  const a = await run(posts, { query: { view: 'performance', key: 'view', refresh: '1' } }); // 주인장 강제 갱신
  const m = a.body.market;
  assert.equal(m.status, 'ok');
  assert.deepEqual(m.series.KOSPI.rows, [['2026-11-30', 100], ['2026-12-01', 101], ['2026-12-02', 99]]); // 원 시세 대신 첫 값=100
  assert.deepEqual(m.series['TIGER 미국S&P500'].rows, [['2026-12-01', 100], ['2026-12-02', 103.333333]]);
  assert.deepEqual(m.series.SPX.rows, [['2026-12-01', 100], ['2026-12-02', 101]]); // ATLAS v18.9 S&P500 일별
  assert.equal(m.series.SPX.cur, 'USD');
  assert.equal(m.unavailable.SPX, undefined);
  assert.match(m.unavailable['가상전자'], /같은 종목 없음/); // 이름이 비슷한 종목으로 대신 잇지 않음
  const first = atlasCalls;
  assert.ok(first > 0);
  const b = await run(posts, { query: { view: 'performance', key: 'view' } });
  assert.equal(atlasCalls, first); // 같은 날 두 번째 조회는 DB만 읽음
  assert.deepEqual(b.body.market.series.KOSPI.rows, m.series.KOSPI.rows);
  const rows = (await db.query('SELECT count(*)::int n FROM market_daily')).rows[0].n;
  assert.equal(Number(rows), 8); // DB에는 원 종가 저장 (KOSPI 3 + ETF 2 + SPX 2 + USD 환율 1)
  const pub = await run(posts, { query: { view: 'performance' } });
  assert.equal(pub.body.market.status, 'ok'); // 방문자 공개
  assert.doesNotMatch(JSON.stringify(pub.body.market), /4040|15500|6868/); // 원 시세 미노출
  process.env.MARKET_PUBLIC = '0';
  const hid = await run(posts, { query: { view: 'performance' } });
  assert.equal(hid.body.market.status, 'private');
  delete process.env.MARKET_PUBLIC;
});
