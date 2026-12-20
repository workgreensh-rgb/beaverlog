// 채널 자동 발행 종단 테스트: 실제 webhook.js·write.js 핸들러 + 임시 Postgres(PGlite) + 가짜 Telegram
// 실행 준비: npm i --no-save @electric-sql/pglite   (없으면 종단 테스트는 건너뜀)
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgresql://u:p@ep-test.local.neon.tech/db';
process.env.TG_TOKEN = '999:TEST';
process.env.TG_SECRET = 'hook';
process.env.OWNER_CHAT_ID = '1';
process.env.VIEW_KEY = 'view';
process.env.TRADE_KEY = 'trade';

const ch = await import('../api/_channel.js');
let PGlite = null;
try { ({ PGlite } = await import('@electric-sql/pglite')); } catch {}
const e2e = { skip: PGlite ? false : 'PGlite 미설치' };

test('발행 대상 판정: 명시적 허용 태그 + 공개만', () => {
  const tag = (text, category = '생각', isPrivate = false) => ch.publishTag({ text, category, isPrivate });
  for (const t of ['생각', '스터디', '시장리뷰', '시황']) {
    assert.equal(tag(`#${t}\n제목`, t === '시장리뷰' ? '시황' : t), `#${t}`);
    assert.equal(tag(`제목\n본문 #${t}, 끝`), `#${t}`);
  }
  for (const t of ['태그 없음', '/시장리뷰\n본문', '#뉴스', '#모닝브리프', '#일기', '#study', '#시황판', '#생각_정리', 'https://a.com/#시황', '생각']) assert.equal(tag(t), null, t);
  for (const t of ['#비공개', '#private', '#비공개글', '#매매', '#매매일지', '#콜', '#call', '#비중콜초안']) assert.equal(tag(`#시황\n내용 ${t}`, '시황'), null, t);
  assert.equal(tag('#시황 #매매가격 상승', '시황'), '#시황');
  assert.equal(tag('#시황', '시황', true), null);
  for (const c of ['콜', '매매일지', 'AI']) assert.equal(tag('#시황', c), null);
});

test('긴 글 분할: 한도 이내, 내용 보존', () => {
  const text = Array.from({ length: 900 }, (_, i) => `줄 ${i} 😀`).join('\n');
  const parts = ch.splitForTelegram(text);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 4096));
  assert.equal(parts.join('\n'), text);
});

// ── 종단 환경 ──
let db, webhook, write, calls, fail, nextId, chatMsg = 100;
const TEXT_OIDS = [16, 20, 21, 23, 25, 114, 3802, 700, 701, 1043, 1082, 1114, 1184, 1700];
const raw = Object.fromEntries(TEXT_OIDS.map((o) => [o, (v) => (v === null ? null : String(v))]));
const CH = '@beaverlog';
const channelCalls = (m) => calls.filter((c) => String(c.chat_id) === CH && (!m || c.method === m));
const dms = () => calls.filter((c) => String(c.chat_id) === '1' && c.method === 'sendMessage').map((c) => c.text);

if (PGlite) {
  db = new PGlite();
  await db.exec(`CREATE TABLE journal_posts (id serial PRIMARY KEY, tg_msg_id text UNIQUE, title text, body text, category text,
    is_private boolean DEFAULT false, attachments jsonb DEFAULT '[]', likes int DEFAULT 0, posted_at timestamptz, updated_at timestamptz DEFAULT now())`);
  globalThis.fetch = async (url, opt = {}) => {
    url = String(url);
    if (url.includes('neon.tech')) {
      const q = JSON.parse(opt.body);
      try {
        const r = await db.query(q.query, q.params, { rowMode: 'array', parsers: raw, serializers: raw });
        return new Response(JSON.stringify({ fields: r.fields, rows: r.rows, command: 'X', rowCount: r.rows.length }), { status: 200 });
      } catch (e) { return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400 }); }
    }
    assert.match(url, /^https:\/\/api\.telegram\.org\/bot999:TEST\//);
    const method = url.split('/').pop();
    const p = typeof opt.body === 'string' ? JSON.parse(opt.body) : Object.fromEntries(opt.body.entries());
    calls.push({ method, ...p });
    const f = String(p.chat_id) === CH && fail[method];
    if (f) {
      const v = typeof f === 'function' ? f(p) : f;
      if (v === 'timeout') throw new Error('timeout');
      if (v) return new Response(JSON.stringify({ ok: false, ...v }));
    }
    const one = () => ({ message_id: nextId++, photo: [{ file_id: `up${nextId}` }] });
    return new Response(JSON.stringify({ ok: true, result: method === 'sendMediaGroup' ? p.media.map(one) : method.startsWith('send') ? one() : true }));
  };
  webhook = (await import('../api/webhook.js')).default;
  write = (await import('../api/write.js')).default;
}
function reset() { calls = []; fail = {}; nextId = 5000; process.env.TG_CHANNEL_ID = CH; }
async function run(handler, req) {
  const out = { code: 200 };
  const res = { status(c) { out.code = c; return this; }, send(b) { out.body = b; return this; }, json(b) { out.body = b; return this; }, setHeader() {} };
  await handler({ method: 'POST', query: {}, headers: {}, ...req }, res);
  return out;
}
const hook = (update) => run(webhook, { headers: { 'x-telegram-bot-api-secret-token': 'hook' }, body: update });
const dm = (over) => ({ message_id: chatMsg++, date: 1797000000, chat: { id: 1, type: 'private' }, ...over });
const post = async (key) => (await db.query('SELECT * FROM journal_posts WHERE tg_msg_id=$1', [key])).rows[0];
const row = async (key) => (await db.query('SELECT * FROM channel_posts WHERE post_key=$1', [key])).rows[0];
const keyOf = (m) => `1:${m.message_id}`;
const web = (method, body) => run(write, { method, body: { key: 'view', ...body } });

test('기능 꺼짐: 기존 저장만 동작하고 채널 테이블도 만들지 않음', e2e, async () => {
  reset(); delete process.env.TG_CHANNEL_ID;
  const m = dm({ text: '#시황\n꺼짐' });
  await hook({ message: m });
  assert.equal((await post(keyOf(m))).category, '시황');
  assert.equal(channelCalls().length, 0);
  assert.equal((await db.query(`SELECT to_regclass('channel_posts') t`)).rows[0].t, null);
  // 켠 뒤 과거 글을 수정해도 소급 게시하지 않음 (봇·웹 모두)
  reset();
  await hook({ edited_message: { ...m, text: '#시황\n꺼짐 수정' } });
  await web('PUT', { post_id: (await post(keyOf(m))).id, title: '#시황 웹수정', body: 'x', category: '시황', isPrivate: false });
  assert.equal((await post(keyOf(m))).title, '#시황 웹수정');
  assert.equal(channelCalls().length, 0);
});

test('허용 태그 4종은 직접 게시(포워드 아님), 원문·서식 유지', e2e, async () => {
  for (const t of ['생각', '스터디', '시장리뷰', '시황']) {
    reset();
    const entities = [{ type: 'bold', offset: 0, length: 2 }, { type: 'custom_emoji', offset: 3, length: 2, custom_emoji_id: '1' }];
    const m = dm({ text: `#${t}\n제목\n\n본문`, entities });
    await hook({ message: m });
    const c = channelCalls();
    assert.equal(c.length, 1); assert.equal(c[0].method, 'sendMessage');
    assert.equal(c[0].text, m.text);
    assert.deepEqual(c[0].entities, [entities[0]]);
    assert.equal((await row(keyOf(m))).state, 'live');
    assert.ok(dms().some((x) => x.includes('저장 완료')) && dms().some((x) => x.includes('https://t.me/beaverlog/')));
  }
});

test('태그 없음·비공개·매매·콜·AI·뉴스·남의 글 전달은 저장만 하고 게시하지 않음', e2e, async () => {
  const cases = [['그냥 글', '생각', false], ['/시장리뷰\n글', '생각', false], ['#시황 #비공개\n글', '시황', true], ['#매매\n글', '매매일지', true],
    ['#콜\n글', '콜', true], ['#AI\n글', 'AI', false], ['#뉴스\n글', '시황', false], ['#모닝브리프\n글', '시황', false], ['#생각 #콜\n글', '생각', false]];
  for (const [text, cat, priv] of cases) {
    reset();
    const m = dm({ text });
    await hook({ message: m });
    const p = await post(keyOf(m));
    assert.deepEqual([p.category, p.is_private], [cat, priv], text);
    assert.equal(channelCalls().length, 0, text);
    assert.equal((await row(keyOf(m))).raw_text, '', '비대상 본문은 채널 테이블에 복사하지 않음');
  }
  reset();
  const fwd = dm({ text: '#시황\n남의 글', forward_origin: { type: 'channel', chat: { id: -1 } } });
  await hook({ message: fwd });
  assert.ok(await post(keyOf(fwd))); assert.equal(channelCalls().length, 0);
});

test('같은 업데이트 재전송·동시 도착에도 1회만 게시', e2e, async () => {
  reset();
  const m = dm({ text: '#시황\n중복' });
  await Promise.all([hook({ message: m }), hook({ message: m })]);
  await hook({ message: m });
  assert.equal(channelCalls().length, 1);
});

test('사진은 설명글과 함께, 이미지 파일은 문서로, 일반 파일은 글만', e2e, async () => {
  reset();
  const m = dm({ caption: '#시황\n차트', photo: [{ file_id: 's' }, { file_id: 'big' }] });
  await hook({ message: m });
  assert.deepEqual(channelCalls().map((c) => [c.method, c.photo, c.caption]), [['sendPhoto', 'big', '#시황\n차트']]);
  await hook({ edited_message: { ...m, caption: '#시황\n차트 수정' } });
  assert.equal(channelCalls('editMessageCaption')[0].caption, '#시황\n차트 수정');
  reset();
  await hook({ message: dm({ caption: '#스터디\n원본', document: { file_id: 'png', file_name: 'a.png', mime_type: 'image/png' } }) });
  assert.equal(channelCalls()[0].method, 'sendDocument');
  reset();
  await hook({ message: dm({ caption: '#스터디\n자료', document: { file_id: 'pdf', file_name: 'a.pdf', mime_type: 'application/pdf' } }) });
  assert.deepEqual(channelCalls().map((c) => c.method), ['sendMessage']);
  assert.ok(dms().some((x) => x.includes('이미지가 아닌 첨부')));
});

test('설명글 한도 초과: 사진 뒤 본문 별도 게시, 수정으로 길어지면 본문 이동', e2e, async () => {
  reset();
  const long = '#시황\n' + '가'.repeat(1500);
  await hook({ message: dm({ caption: long, photo: [{ file_id: 'p' }] }) });
  assert.deepEqual(channelCalls().map((c) => c.method), ['sendPhoto', 'sendMessage']);
  assert.equal(channelCalls()[0].caption, undefined);
  reset();
  const m = dm({ caption: '#시황\n짧음', photo: [{ file_id: 'p' }] });
  await hook({ message: m });
  await hook({ edited_message: { ...m, caption: long } });
  assert.deepEqual(channelCalls().map((c) => c.method), ['sendPhoto', 'sendMessage', 'editMessageCaption']);
  assert.equal(channelCalls('editMessageCaption')[0].caption, '');
  await hook({ edited_message: { ...m, caption: long + '끝' } });
  assert.equal(channelCalls('editMessageText').length, 1);
});

test('앨범: 여러 장을 한 번에 게시, 순서 유지, 설명글 수정 시 사진 중복 없음', e2e, async () => {
  reset();
  const base = chatMsg; chatMsg += 3;
  const piece = (i, caption) => ({ message_id: base + i, date: 1797000000, chat: { id: 1, type: 'private' }, media_group_id: 'A', photo: [{ file_id: `f${i}` }], ...(caption ? { caption } : {}) });
  for (const p of [piece(0, '#시황\n앨범'), piece(2), piece(1)]) await hook({ message: p });
  await new Promise((r) => setTimeout(r, 5500));
  const c = channelCalls();
  assert.equal(c.length, 1); assert.equal(c[0].method, 'sendMediaGroup');
  assert.deepEqual(c[0].media.map((x) => [x.media, x.caption]), [['f0', '#시황\n앨범'], ['f1', undefined], ['f2', undefined]]);
  await hook({ edited_message: piece(0, '#시황\n앨범 수정') });
  const p = await post('grp:1:A');
  assert.equal(p.title, '앨범 수정'); assert.equal(p.attachments.length, 3);
  assert.deepEqual(channelCalls().map((x) => x.method), ['sendMediaGroup', 'editMessageCaption']);
  await hook({ edited_message: piece(0, '#시황 #비공개\n앨범') });
  assert.equal((await post('grp:1:A')).is_private, true);
  assert.equal(channelCalls('deleteMessage').length, 3);
});

test('수정: 내용 반영, 비공개 전환·태그 제거 시 삭제, 새 글에 태그를 나중에 달면 게시', e2e, async () => {
  reset();
  const m = dm({ text: '#시황\n원문' });
  await hook({ message: m });
  await hook({ edited_message: { ...m, text: '#시황\n수정' } });
  await hook({ edited_message: { ...m, text: '#시황\n수정' } });
  assert.deepEqual(channelCalls().map((c) => c.method), ['sendMessage', 'editMessageText']);
  await hook({ edited_message: { ...m, text: '#시황 #비공개\n수정' } });
  assert.equal(channelCalls('deleteMessage').length, 1);
  assert.equal((await row(keyOf(m))).state, 'none');
  reset();
  const n = dm({ text: '태그 깜빡' });
  await hook({ message: n });
  assert.equal(channelCalls().length, 0);
  await hook({ edited_message: { ...n, text: '#생각\n태그 추가' } });
  assert.equal(channelCalls('sendMessage').length, 1);
  await hook({ edited_message: { ...n, text: '태그 제거' } });
  assert.equal(channelCalls('deleteMessage').length, 1);
});

test('동시 수정: 마지막 저장 상태로 수렴', e2e, async () => {
  reset();
  const m = dm({ text: '#시황\n0' });
  const first = hook({ message: m });
  await first;
  await Promise.all([hook({ edited_message: { ...m, text: '#시황\n1' } }), hook({ edited_message: { ...m, text: '#시황\n2' } })]);
  const r = await row(keyOf(m));
  assert.equal(r.synced_text, r.raw_text);
  assert.equal(channelCalls('editMessageText').at(-1).text, r.raw_text);
});

test('웹 수정·삭제 연동: 태그 유지, 무변경 시 호출 없음, 사진 추가는 답글, 비공개 전환은 삭제', e2e, async () => {
  reset();
  const m = dm({ text: '#시황\n제목\n본문', entities: [{ type: 'bold', offset: 4, length: 2 }] });
  await hook({ message: m });
  const id = (await post(keyOf(m))).id;
  const put = (o) => web('PUT', { post_id: id, title: '제목', body: '본문', category: '시황', isPrivate: false, ...o });
  await put({});
  assert.equal(channelCalls().length, 1);
  await put({ body: '새 본문' });
  assert.equal(channelCalls('editMessageText')[0].text, '#시황\n제목\n새 본문');
  await put({ body: '새 본문', category: '스터디' });
  assert.equal(channelCalls('editMessageText')[1].text, '#스터디\n제목\n새 본문');
  await put({ body: '새 본문', category: '스터디', files: [{ name: 'c.png', mime: 'image/png', data: 'AA==' }] });
  assert.equal(channelCalls('sendPhoto')[0].reply_parameters.message_id, (await row(keyOf(m))).messages[0].id);
  const r = await web('DELETE', { post_id: id });
  assert.equal(r.body.ok, true); assert.equal(await post(keyOf(m)), undefined);
  assert.equal(channelCalls('deleteMessage').length, 2);

  for (const change of [{ isPrivate: true }, { category: '콜', isPrivate: true }, { category: 'AI' }]) {
    reset();
    const k = dm({ text: '#생각\n제목\n본문' });
    await hook({ message: k });
    await web('PUT', { post_id: (await post(keyOf(k))).id, title: '제목', body: '본문', category: '생각', isPrivate: false, ...change });
    assert.equal(channelCalls('deleteMessage').length, 1, JSON.stringify(change));
  }
});

test('웹 새 글: 태그를 직접 쓴 공개 글만', e2e, async () => {
  reset();
  await web('POST', { title: '제목', body: '본문', category: '시황', isPrivate: false });
  await web('POST', { title: '#시황 제목', body: '본문', category: '시황', isPrivate: true });
  assert.equal(channelCalls().length, 0);
  const r = await web('POST', { title: '#시황 제목', body: '본문', category: '시황', isPrivate: false });
  assert.equal(r.body.ok, true);
  assert.equal(channelCalls('sendMessage')[0].text, '#시황 제목\n본문');
});

test('실패 처리: 확정 실패는 저장 유지·수정 시 재게시, 결과 불명은 재전송 금지, 삭제 실패는 링크 알림', e2e, async () => {
  reset(); fail.sendMessage = { error_code: 403, description: 'Forbidden: need administrator rights' };
  const m = dm({ text: '#시황\n권한 없음' });
  await hook({ message: m });
  assert.ok(await post(keyOf(m)));
  assert.ok(dms().some((x) => x.includes('채널 게시 실패')));
  fail = {};
  await hook({ edited_message: { ...m, text: '#시황\n권한 복구' } });
  assert.equal((await row(keyOf(m))).state, 'live');

  reset(); fail.sendMessage = 'timeout';
  const u = dm({ text: '#시황\n불명' });
  await hook({ message: u });
  fail = {};
  await hook({ message: u });
  await hook({ edited_message: { ...u, text: '#시황\n불명 수정' } });
  assert.equal(channelCalls('sendMessage').length, 1);
  assert.equal((await post(keyOf(u))).title, '불명 수정');

  reset();
  const d = dm({ text: '#시황\n오래된 글' });
  await hook({ message: d });
  fail.deleteMessage = { error_code: 400, description: "Bad Request: message can't be deleted" };
  const r = await web('DELETE', { post_id: (await post(keyOf(d))).id });
  assert.equal(r.body.ok, true);
  assert.ok(dms().some((x) => x.includes('지우지 못했습니다') && x.includes('https://t.me/beaverlog/')));
  assert.ok(!dms().some((x) => x.includes('삭제했습니다')));
  assert.equal((await row(keyOf(d))).messages.length, 1);
});

test('부분 실패: 사진 게시 후 본문이 거절되면 사진을 회수', e2e, async () => {
  reset(); fail.sendMessage = { error_code: 400, description: 'Bad Request' };
  await hook({ message: dm({ caption: '#시황\n' + '가'.repeat(1500), photo: [{ file_id: 'p' }] }) });
  assert.deepEqual(channelCalls().map((c) => c.method), ['sendPhoto', 'sendMessage', 'deleteMessage']);
});

test('전송 도중 중단된 글은 재전송하지 않음', e2e, async () => {
  reset();
  const m = dm({ text: '#시황\n중단' });
  await hook({ message: m });
  await db.query(`UPDATE channel_posts SET state='sending', locked_at=now()-interval '5 minutes' WHERE post_key=$1`, [keyOf(m)]);
  await hook({ message: m });
  assert.equal(channelCalls('sendMessage').length, 1);
  assert.equal((await row(keyOf(m))).state, 'unknown');
});

test('체결 알림·매매 사유 답장은 채널로 나가지 않음, /channel_check는 게시 없이 조회만', e2e, async () => {
  reset();
  const trade = (await import('../api/trade.js')).default;
  const t = await run(trade, { body: { key: 'trade', text: '해외주식 매수 PANW 체결수량 10 체결가 USD 180 #시황' } });
  assert.equal(t.body.ok, true);
  const bot = (await db.query('SELECT * FROM trade_links ORDER BY created_at DESC LIMIT 1')).rows[0];
  await hook({ message: dm({ text: '#시황 사유', reply_to_message: { message_id: Number(bot.bot_msg_id) } }) });
  assert.match((await post(bot.post_key)).body, /사유\] /);
  await hook({ message: dm({ text: '/channel_check' }) });
  assert.deepEqual(channelCalls().map((c) => c.method), ['getChat', 'getChatMember']);
});
