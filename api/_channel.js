// 비버로그 글 → 텔레그램 공개 채널(@beaverlog) 선택적 자동 발행
// - 켜기: Vercel 환경변수 TG_CHANNEL_ID (예: @beaverlog). 값이 없으면 아무 동작도 하지 않음
// - 대상: 본문에 #생각 #스터디 #시장리뷰 #시황 을 직접 쓴 공개 글만. #비공개·매매·콜은 항상 제외
// - 소급 금지: 기능이 켜진 뒤 새로 저장된 글만 channel_posts에 행이 생기고, 행이 없는 글은 수정해도 게시하지 않음
// - 중복 방지: 글 키당 1행 + 잠금. 전송 결과가 불명확하면(시간 초과 등) 다시 보내지 않고 주인에게 알림
// - 이 모듈의 오류는 아카이브 저장에 영향을 주지 않음 (공개 함수는 예외를 던지지 않음)
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);
const CAPTION_MAX = 1024;
const TEXT_MAX = 4096;
const ALBUM_SETTLE_MS = 4000;
const CATEGORIES = ['생각', '스터디', '시황'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const channelId = () => (process.env.TG_CHANNEL_ID || '').trim();
const ownerId = () => (process.env.OWNER_CHAT_ID || '').trim();
export const channelEnabled = () => Boolean(channelId() && process.env.TG_TOKEN);

// ── 발행 대상 판정 ──
const ALLOWED_RE = /(?<![\p{L}\p{N}_#&/])#(생각|스터디|시장리뷰|시황)(?![\p{L}\p{N}_])/u;
const BLOCKED_RE = /#(비공개|private|비중콜|종목콜|롱숏콜|주가콜)|#(매매일지|매매|콜|call)(?![가-힣a-zA-Z0-9])/i;

export function explicitTag(text) {
  const m = String(text || '').match(ALLOWED_RE);
  return m ? `#${m[1]}` : null;
}
export function publishTag({ text, category, isPrivate }) {
  if (isPrivate || !CATEGORIES.includes(category) || BLOCKED_RE.test(text || '')) return null;
  return explicitTag(text);
}
export const isChannelMedia = (a) => Boolean(a && a.file_id && (a.type === 'photo' || (a.type === 'document' && /^image\//i.test(a.mime || ''))));

// 다른 사람·채널의 글을 전달한 메시지는 본인이 태그를 작성한 글이 아니므로 제외
export function forwardedFromOthers(msg) {
  const o = msg.forward_origin;
  if (!o) return false;
  return !(o.type === 'user' && String(o.sender_user?.id) === ownerId());
}

export function splitForTelegram(text, max = TEXT_MAX) {
  const out = [];
  let rest = String(text);
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 4) cut = max;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--; // 이모지 중간 절단 방지
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

// ── Telegram 호출: ok / 확정 실패 / 결과 불명(unknown) 구분 ──
async function call(method, payload, retried = false) {
  let j;
  try {
    const r = await fetch(`https://api.telegram.org/bot${process.env.TG_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    j = await r.json();
  } catch {
    return { ok: false, unknown: true, description: '응답 없음(시간 초과 또는 통신 오류)' };
  }
  if (j.ok) return j;
  const wait = j.parameters?.retry_after;
  if (j.error_code === 429 && wait <= 5 && !retried) {
    await sleep(wait * 1000);
    return call(method, payload, true);
  }
  return { ok: false, unknown: j.error_code >= 500, description: j.description || '알 수 없는 오류' };
}
class SendError extends Error {
  constructor(r) { super(r.description); this.unknown = Boolean(r.unknown); }
}
async function must(method, payload) {
  const r = await call(method, payload);
  if (!r.ok) throw new SendError(r);
  return r.result;
}

async function notify(text) {
  if (ownerId()) await call('sendMessage', { chat_id: ownerId(), text, disable_notification: true, link_preview_options: { is_disabled: true } });
}
function linkOf(id) {
  const c = channelId();
  return c.startsWith('@') ? `https://t.me/${c.slice(1)}/${id}` : `https://t.me/c/${c.replace(/^-100/, '')}/${id}`;
}
const linksOf = (messages) => messages.map((m) => linkOf(m.id)).join('\n');

// ── 저장소 (기존 테이블은 변경하지 않음) ──
async function ensureTable() {
  await sql`CREATE TABLE IF NOT EXISTS channel_posts (
    post_key     text PRIMARY KEY,
    wanted       boolean NOT NULL DEFAULT false,
    tag          text,
    raw_text     text NOT NULL DEFAULT '',
    extra        jsonb NOT NULL DEFAULT '{}'::jsonb,
    title        text,
    body         text,
    category     text,
    media        jsonb NOT NULL DEFAULT '[]'::jsonb,
    state        text NOT NULL DEFAULT 'none',
    messages     jsonb NOT NULL DEFAULT '[]'::jsonb,
    synced_text  text,
    synced_extra jsonb,
    sent_media   jsonb NOT NULL DEFAULT '[]'::jsonb,
    last_error   text,
    locked_at    timestamptz,
    touched_at   timestamptz NOT NULL DEFAULT now(),
    created_at   timestamptz NOT NULL DEFAULT now()
  )`;
}
const saveMessages = (key, messages) => sql`UPDATE channel_posts SET messages = ${JSON.stringify(messages)}::jsonb WHERE post_key = ${key}`;
const saveState = (key, state, error = null) => sql`UPDATE channel_posts SET state = ${state}, last_error = ${error} WHERE post_key = ${key}`;

// 비공개·비대상 글은 본문을 이 테이블에 복사해 두지 않는다
function desired({ text, extra, tag, title, body, category }) {
  return tag
    ? { wanted: true, tag, text, extra: JSON.stringify(extra || {}), title, body, category }
    : { wanted: false, tag: null, text: '', extra: '{}', title: null, body: null, category: null };
}
function extraOf(msg) {
  const entities = (msg.entities || msg.caption_entities || []).filter((e) => e.type !== 'custom_emoji'); // 봇은 커스텀 이모지 전송 불가
  const out = {};
  if (entities.length) out.entities = entities;
  if (msg.link_preview_options) out.link_preview_options = msg.link_preview_options;
  return out;
}

async function upsertNew(key, d, media) {
  await sql`
    INSERT INTO channel_posts (post_key, wanted, tag, raw_text, extra, title, body, category, media)
    VALUES (${key}, ${d.wanted}, ${d.tag}, ${d.text}, ${d.extra}::jsonb, ${d.title}, ${d.body}, ${d.category}, ${JSON.stringify(media)}::jsonb)
    ON CONFLICT (post_key) DO UPDATE
    SET wanted = EXCLUDED.wanted, tag = EXCLUDED.tag, raw_text = EXCLUDED.raw_text, extra = EXCLUDED.extra,
        title = EXCLUDED.title, body = EXCLUDED.body, category = EXCLUDED.category`;
}
async function updateExisting(key, d, addMedia = []) {
  const rows = await sql`
    UPDATE channel_posts
    SET wanted = ${d.wanted}, tag = ${d.tag}, raw_text = ${d.text}, extra = ${d.extra}::jsonb,
        title = ${d.title}, body = ${d.body}, category = ${d.category},
        media = media || ${JSON.stringify(addMedia)}::jsonb
    WHERE post_key = ${key} RETURNING post_key`;
  return rows.length > 0;
}

// ── 전송 ──
async function sendMedia(list, caption, replyTo) {
  const base = { chat_id: channelId() };
  if (replyTo) base.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  const type = list[0].type;
  const cap = caption ? { caption: caption.text, ...(caption.entities ? { caption_entities: caption.entities } : {}) } : {};
  if (list.length === 1) {
    const r = await must(type === 'photo' ? 'sendPhoto' : 'sendDocument', { ...base, [type]: list[0].file_id, ...cap });
    return [r.message_id];
  }
  const media = list.map((m, i) => ({ type, media: m.file_id, ...(i === 0 ? cap : {}) }));
  return (await must('sendMediaGroup', { ...base, media })).map((m) => m.message_id);
}
async function sendText(text, extra, replyTo) {
  const p = { chat_id: channelId(), text };
  if (extra?.entities) p.entities = extra.entities;
  if (extra?.link_preview_options) p.link_preview_options = extra.link_preview_options;
  if (replyTo) p.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  return (await must('sendMessage', p)).message_id;
}
// 사진·이미지 파일은 한 묶음에 섞을 수 없어 종류별로, 최대 10개씩
function mediaGroups(list) {
  const out = [];
  for (const type of ['photo', 'document']) {
    const same = list.filter((m) => m.type === type);
    for (let i = 0; i < same.length; i += 10) out.push(same.slice(i, i + 10));
  }
  return out;
}
function uniqueMedia(media) {
  const seen = new Set();
  return media
    .filter((m) => { const k = m.mid || m.file_id; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (a.mid || 0) - (b.mid || 0)); // 앨범은 원래 사진 순서 (웹 첨부는 mid 없음 → 입력 순서 유지)
}
// 서식(entities)은 한 메시지에 그대로 들어갈 때만 사용
const entitiesIfWhole = (row, chunks) => (chunks.length === 1 ? row.extra : { link_preview_options: row.extra?.link_preview_options });

async function remove(messages) {
  const left = [];
  let error = '';
  for (const m of messages) {
    const r = await call('deleteMessage', { chat_id: channelId(), message_id: m.id });
    if (!r.ok && !/message to delete not found/i.test(r.description)) { left.push(m); error = r.description; }
  }
  return { left, error };
}

async function publish(row) {
  const key = row.post_key;
  const messages = [];
  const media = uniqueMedia(row.media);
  await sql`UPDATE channel_posts SET state = 'sending', messages = '[]'::jsonb, last_error = NULL WHERE post_key = ${key}`;
  try {
    const asCaption = media.length > 0 && row.raw_text.length <= CAPTION_MAX;
    let first = asCaption;
    for (const group of mediaGroups(media)) {
      const ids = await sendMedia(group, first ? { text: row.raw_text, entities: row.extra?.entities } : null);
      ids.forEach((id, i) => messages.push({ id, kind: first && i === 0 ? 'caption' : 'media' }));
      first = false;
      await saveMessages(key, messages);
    }
    if (!asCaption) {
      const chunks = splitForTelegram(row.raw_text);
      for (const c of chunks) {
        messages.push({ id: await sendText(c, entitiesIfWhole(row, chunks)), kind: 'text' });
        await saveMessages(key, messages);
      }
    }
  } catch (e) {
    if (!(e instanceof SendError)) throw e;
    if (e.unknown) {
      await saveState(key, 'unknown', e.message);
      await notify(`⚠️ 채널 게시 결과를 확인하지 못했습니다 (${e.message}).\n중복을 막기 위해 다시 보내지 않았습니다. 채널을 직접 확인해 주세요.\n아카이브 저장은 정상입니다.`);
      return;
    }
    const { left } = await remove(messages);
    await saveMessages(key, left);
    await saveState(key, left.length ? 'unknown' : 'none', e.message);
    await notify(`⚠️ 채널 게시 실패: ${e.message}\n아카이브 저장은 정상입니다.${left.length ? `\n일부 글이 채널에 남아 있습니다. 직접 지워 주세요.\n${linksOf(left)}` : '\n원인 해결 후 봇에 보낸 글을 수정하면 다시 게시합니다.'}`);
    return;
  }
  await sql`
    UPDATE channel_posts SET state = 'live', synced_text = ${row.raw_text}, synced_extra = ${JSON.stringify(row.extra)}::jsonb,
      sent_media = ${JSON.stringify(media)}::jsonb, last_error = NULL
    WHERE post_key = ${key}`;
  await notify(`📣 채널 게시 완료 · ${row.tag}\n${linkOf(messages[0].id)}`);
}

async function editCall(method, payload) {
  const r = await call(method, { chat_id: channelId(), ...payload });
  if (!r.ok && !/message is not modified/i.test(r.description)) throw new SendError({ ...r, unknown: false }); // 수정은 다시 시도해도 중복이 생기지 않음
}

async function syncEdit(row) {
  const key = row.post_key;
  let messages = row.messages;
  const root = messages[0]?.id;
  const media = uniqueMedia(row.media);
  const sent = new Set(row.sent_media.map((m) => m.mid || m.file_id));
  const added = media.filter((m) => !sent.has(m.mid || m.file_id));
  const textChanged = row.raw_text !== row.synced_text || JSON.stringify(row.extra) !== JSON.stringify(row.synced_extra);
  if (!textChanged && !added.length) return;
  const push = async (m) => { messages = [...messages, m]; await saveMessages(key, messages); };
  try {
    if (textChanged) {
      const caption = messages.find((m) => m.kind === 'caption');
      if (caption && row.raw_text.length <= CAPTION_MAX) {
        await editCall('editMessageCaption', { message_id: caption.id, caption: row.raw_text, ...(row.extra?.entities ? { caption_entities: row.extra.entities } : {}) });
      } else {
        const chunks = splitForTelegram(row.raw_text);
        const extra = entitiesIfWhole(row, chunks);
        const slots = messages.filter((m) => m.kind === 'text');
        for (let i = 0; i < chunks.length; i++) {
          if (slots[i]) {
            await editCall('editMessageText', {
              message_id: slots[i].id, text: chunks[i],
              ...(extra?.entities ? { entities: extra.entities } : {}),
              ...(extra?.link_preview_options ? { link_preview_options: extra.link_preview_options } : {}),
            });
          } else await push({ id: await sendText(chunks[i], extra, root), kind: 'text' });
        }
        if (caption) { // 설명글 한도(1,024자)를 넘게 늘어난 경우: 본문을 별도 글로 옮기고 사진 설명은 비움
          await editCall('editMessageCaption', { message_id: caption.id, caption: '' });
          messages = messages.map((m) => (m.id === caption.id ? { ...m, kind: 'media' } : m));
          await saveMessages(key, messages);
        }
        const extraSlots = slots.slice(chunks.length);
        if (extraSlots.length) {
          const { left, error } = await remove(extraSlots);
          messages = messages.filter((m) => !extraSlots.includes(m) || left.includes(m));
          await saveMessages(key, messages);
          if (left.length) throw new SendError({ description: `남은 조각 삭제 실패: ${error}` });
        }
      }
      await sql`UPDATE channel_posts SET synced_text = ${row.raw_text}, synced_extra = ${JSON.stringify(row.extra)}::jsonb WHERE post_key = ${key}`;
    }
    // 나중에 추가된 사진은 기존 글에 끼워 넣을 수 없어 원래 글의 답글로 게시
    const done = [...row.sent_media];
    for (const group of mediaGroups(added)) {
      for (const id of await sendMedia(group, null, root)) await push({ id, kind: 'media' });
      done.push(...group);
      await sql`UPDATE channel_posts SET sent_media = ${JSON.stringify(done)}::jsonb WHERE post_key = ${key}`;
    }
  } catch (e) {
    if (!(e instanceof SendError)) throw e;
    await saveState(key, e.unknown ? 'unknown' : 'live', e.message);
    await notify(`⚠️ 채널 글 수정이 완전히 반영되지 않았습니다: ${e.message}\n아카이브 수정은 정상입니다. 채널을 확인해 주세요.\n${linkOf(root)}`);
    return;
  }
  await saveState(key, 'live');
  await notify(`📣 채널 글 수정 반영\n${linkOf(root)}`);
}

async function takeDown(row) {
  const key = row.post_key;
  const { left, error } = await remove(row.messages);
  await saveMessages(key, left);
  if (left.length) {
    await saveState(key, row.state, error);
    await notify(`⚠️ 채널 글을 지우지 못했습니다: ${error}\n텔레그램은 게시 후 48시간이 지난 글의 봇 삭제를 제한할 수 있습니다. 아래 글을 채널에서 직접 지워 주세요.\n${linksOf(left)}`);
    return;
  }
  if (row.state === 'unknown') {
    await notify('⚠️ 이 글은 이전 게시 결과가 불명확했습니다. 확인된 채널 글은 지웠으나 남은 글이 있는지 직접 확인해 주세요.');
    return;
  }
  await sql`UPDATE channel_posts SET state = 'none', synced_text = NULL, synced_extra = NULL, sent_media = '[]'::jsonb, last_error = NULL WHERE post_key = ${key}`;
  await notify('📣 채널 글도 삭제했습니다.');
}

// 원하는 상태(wanted·raw_text·media)에 채널을 맞춘다. 같은 요청이 여러 번 와도 결과는 같다
async function reconcile(key, { album = false } = {}) {
  let row;
  for (let i = 0; i < 12 && !row; i++) {
    if (i) await sleep(1000);
    const rows = await sql`
      UPDATE channel_posts SET locked_at = now()
      WHERE post_key = ${key} AND (locked_at IS NULL OR locked_at < now() - interval '90 seconds')
      RETURNING *`;
    row = rows[0];
  }
  if (!row) {
    await notify('⚠️ 같은 글의 채널 작업이 끝나지 않아 최신 변경을 반영하지 못했습니다. 채널을 확인해 주세요.');
    return;
  }
  try {
    if (row.state === 'sending') { // 이전 실행이 전송 도중 중단됨: 게시 여부를 알 수 없으므로 재전송하지 않음
      row.state = 'unknown';
      await saveState(key, 'unknown', '전송 도중 중단');
      await notify('⚠️ 채널 게시가 도중에 중단된 글이 있습니다. 중복을 막기 위해 다시 보내지 않았습니다. 채널을 확인해 주세요.');
    }
    let wanted = row.wanted;
    if (wanted) { // 보내기 직전 아카이브의 실제 저장·공개 상태를 다시 확인
      const p = await sql`SELECT is_private, category FROM journal_posts WHERE tg_msg_id = ${key}`;
      wanted = Boolean(p.length && !p[0].is_private && CATEGORIES.includes(p[0].category));
    }
    if (!wanted) {
      if (row.messages.length || row.state === 'unknown') await takeDown(row);
    } else if (row.state === 'none') await publish(row);
    else if (row.state === 'live') await syncEdit(row);
    else if (!album) await notify('⚠️ 이전 게시 결과가 불명확한 글이라 채널에는 반영하지 않았습니다. 채널에서 직접 수정해 주세요.');
  } finally {
    await sql`UPDATE channel_posts SET locked_at = NULL WHERE post_key = ${key}`;
  }
}

async function guarded(fn) {
  if (!channelEnabled()) return;
  try {
    await ensureTable();
    await fn();
  } catch (e) {
    console.error('channel', e?.message || e);
    try { await notify('⚠️ 채널 연동 처리 중 오류가 났습니다. 아카이브 저장에는 영향이 없습니다. 채널을 확인해 주세요.'); } catch {}
  }
}

// ── webhook.js 에서 호출 ──
// 봇 DM 새 글 (저장 성공 후)
export const channelNewMessage = (key, msg, post, attachment) => guarded(async () => {
  const text = msg.text || msg.caption || '';
  let tag = publishTag({ text, ...post });
  if (tag && forwardedFromOthers(msg)) {
    tag = null;
    await notify('ℹ️ 전달받은 글이라 채널에는 게시하지 않았습니다. 아카이브에만 저장했습니다.');
  }
  await upsertNew(key, desired({ text, extra: extraOf(msg), tag, ...post }), isChannelMedia(attachment) ? [{ ...attachment, mid: msg.message_id }] : []);
  await reconcile(key);
  if (tag && attachment && !isChannelMedia(attachment)) await notify('ℹ️ 이미지가 아닌 첨부 파일은 채널에 올리지 않았습니다.');
});

// 봇 DM 글 수정 (저장 성공 후). 기능 적용 전 글은 행이 없어 아무 일도 하지 않음
export const channelEditMessage = (key, msg, post) => guarded(async () => {
  const text = msg.text || msg.caption || '';
  const tag = publishTag({ text, ...post });
  if (await updateExisting(key, desired({ text, extra: extraOf(msg), tag, ...post }))) await reconcile(key);
});

// 앨범 조각: 조각마다 기록하고, 마지막 조각 이후 잠시 기다렸다가 한 번에 게시
export const channelAlbumPiece = (key, msg, post, attachment) => guarded(async () => {
  const text = msg.caption || '';
  const media = JSON.stringify(isChannelMedia(attachment) ? [{ ...attachment, mid: msg.message_id }] : []);
  const tag = forwardedFromOthers(msg) ? null : publishTag({ text, ...post });
  const d = desired({ text, extra: extraOf(msg), tag, ...post });
  await sql`
    INSERT INTO channel_posts (post_key, wanted, tag, raw_text, extra, title, body, category, media)
    VALUES (${key}, ${d.wanted}, ${d.tag}, ${d.text}, ${d.extra}::jsonb, ${d.title}, ${d.body}, ${d.category}, ${media}::jsonb)
    ON CONFLICT (post_key) DO UPDATE SET media = channel_posts.media || EXCLUDED.media, touched_at = now()`;
  if (text.trim()) await updateExisting(key, d); // 설명글이 붙은 조각만 본문·대상 여부를 정함
  await sleep(ALBUM_SETTLE_MS);
  const last = await sql`
    SELECT 1 FROM channel_posts
    WHERE post_key = ${key} AND touched_at <= now() - make_interval(secs => ${(ALBUM_SETTLE_MS - 500) / 1000})`;
  if (last.length) await reconcile(key, { album: true });
});

// ── write.js 에서 호출 ──
const composeText = (tag, title, body) =>
  [explicitTag(`${title}\n${body}`) ? '' : tag, title === '(제목 없음)' ? '' : title, body].filter(Boolean).join('\n');

// 웹 새 글: 제목·본문에 태그를 직접 쓴 공개 글만
export const channelWebNew = (key, post, attachments) => guarded(async () => {
  const tag = publishTag({ text: `${post.title}\n${post.body}`, ...post });
  await upsertNew(key, desired({ text: composeText(tag, post.title, post.body), tag, ...post }), attachments.filter(isChannelMedia));
  await reconcile(key);
});

// 웹 수정: 이미 채널 대상인 글은 저장된 태그로 이어서 반영, 아니면 태그를 직접 쓴 경우만 게시
export const channelWebEdit = (key, post, newAttachments) => guarded(async () => {
  const rows = await sql`SELECT * FROM channel_posts WHERE post_key = ${key}`;
  if (!rows.length) return;
  const row = rows[0];
  const full = `${post.title}\n${post.body}`;
  const carry = row.category === post.category ? row.tag : `#${post.category}`; // 분류를 바꾸면 채널 태그도 새 분류로
  const kept = row.wanted && publishTag({ text: `${carry}\n${full}`, ...post }) ? carry : null;
  const tag = publishTag({ text: full, ...post }) || kept;
  const unchanged = tag && row.wanted && row.title === post.title && row.body === post.body && row.category === post.category;
  const d = unchanged
    ? desired({ ...row, text: row.raw_text }) // 내용이 그대로면 원문 서식 유지
    : desired({ text: tag && composeText(tag, post.title, post.body), tag, ...post });
  if (await updateExisting(key, d, newAttachments.filter(isChannelMedia))) await reconcile(key);
});

// 웹 삭제 (아카이브 삭제 성공 후)
export const channelWebDelete = (key) => guarded(async () => {
  if (await updateExisting(key, desired({}))) await reconcile(key);
});

// ── 주인 DM /channel_check: 채널에 아무것도 올리지 않고 권한만 조회 ──
export async function channelCheck() {
  const chat = channelId() || '@beaverlog';
  const c = await call('getChat', { chat_id: chat });
  const m = await call('getChatMember', { chat_id: chat, user_id: Number(String(process.env.TG_TOKEN || '').split(':')[0]) });
  const r = m.result || {};
  const mark = (v) => (v ? '✅' : '❌');
  return [
    `📣 채널 자동 게시: ${channelEnabled() ? '켜짐' : '꺼짐 (TG_CHANNEL_ID 미설정)'}`,
    `채널 ${chat}: ${c.ok ? `✅ ${c.result.title || ''}` : `❌ ${c.description}`}`,
    m.ok
      ? `봇 지위: ${r.status}\n${mark(r.can_post_messages)} 게시 · ${mark(r.can_edit_messages)} 다른 글 수정 · ${mark(r.can_delete_messages)} 다른 글 삭제\n(봇이 올린 글의 게시·수정에는 게시 권한이 필요합니다)`
      : `봇 권한 조회 실패: ${m.description}`,
  ].join('\n');
}
