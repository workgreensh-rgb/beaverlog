// 실전 매매일지 미니앱(/wt) 공통 로직 — 브라우저(wt.html)와 서버(api/_wt.js)가 같이 쓴다. 순수 함수만.
// 기록 형식은 기존 체결 자동화(api/trade.js)와 같은 journal_posts(category='매매일지') 본문 줄 형식을 따른다.
//   제목: "매수 삼성전자 10주 @71000"  ← 공개 수익률 계산(_perf.js parsePost)이 읽는 형식
//   본문: [체결] / [통화] / [증권사] / [체결일] / [기록시각] / [입력] / [유형] / [사유] / --- / [원문]

export const BROKERS = ['교보', '삼성', '기타'];
export const DEFAULT_BROKER = '교보';
export const SIDES = ['매수', '매도'];
// 매매 유형 (Claude 제안 목록, 2026-12-10). 화면 문구 = 저장 값
export const TRADE_TYPES = {
  매수: ['신규 진입', '추가 매수', '물타기', '재진입', '기타'],
  매도: ['익절', '손절', '비중 축소', '전량 청산', '기타'],
};
export const REASON_MAX = 1000;

const txt = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
export const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
export const kstToday = (now = new Date()) => new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10);

// 체결금액 (원 단위 반올림, 표시용)
export const tradeAmount = (qty, price) => (Number.isFinite(qty) && Number.isFinite(price) ? Math.round(qty * price * 100) / 100 : null);
export const won = (n) => (n == null || !Number.isFinite(Number(n)) ? '-' : `${Number(n).toLocaleString('ko-KR', { maximumFractionDigits: 2 })}원`);

export function validType(side, type) {
  return Boolean(TRADE_TYPES[side] && TRADE_TYPES[side].includes(type));
}

// 유형·사유만 작성 (자동 체결 기록 보완)
export function validateNote(side, input) {
  const errors = [];
  if (!validType(side, input && input.type)) errors.push('매매 유형을 선택하세요');
  const r = txt(input && input.reason, REASON_MAX + 1);
  if (!r) errors.push('매매 이유를 입력하세요');
  if (r.length > REASON_MAX) errors.push(`이유는 ${REASON_MAX}자 이하`);
  return { ok: !errors.length, errors };
}

// 수기 체결 (교보 등)
export function validateManual(input, today = kstToday()) {
  const errors = [];
  const i = input || {};
  if (!BROKERS.includes(i.broker)) errors.push('증권사를 선택하세요');
  const name = txt(i.name, 60);
  if (!name) errors.push('종목을 입력하세요');
  if (/[\n\[\]@]/.test(String(i.name || ''))) errors.push('종목명에 [ ] @ 와 줄바꿈은 쓸 수 없습니다');
  if (i.code && !/^[0-9A-Z]{6}$/.test(String(i.code))) errors.push('종목코드는 6자리');
  if (!SIDES.includes(i.side)) errors.push('매수·매도를 선택하세요');
  if (!(typeof i.price === 'number' && Number.isFinite(i.price) && i.price > 0)) errors.push('단가는 0보다 큰 숫자');
  else if (Math.round(i.price * 100) !== i.price * 100) errors.push('단가는 소수 둘째 자리까지');
  if (!(Number.isInteger(i.qty) && i.qty > 0 && i.qty <= 10_000_000)) errors.push('수량은 1 이상 정수');
  if (!isYmd(i.date)) errors.push('체결일 형식 오류');
  else if (i.date > today) errors.push('미래 날짜는 기록할 수 없습니다');
  else if (i.date < '2000-01-01') errors.push('체결일이 너무 이릅니다');
  const n = validateNote(i.side, i);
  if (SIDES.includes(i.side)) errors.push(...n.errors);
  return { ok: !errors.length, errors };
}

// 사유 본문 정리: 다른 태그 줄로 오인되지 않게 줄머리 '['를 바꾸고, 구분선 '---' 줄을 막는다
export function cleanReason(s) {
  return txt(s, REASON_MAX).replace(/\r/g, '').split('\n')
    .map((l) => l.replace(/^\s*\[/, '［').replace(/^-{3,}\s*$/, '—')).join('\n').replace(/\n{3,}/g, '\n\n');
}

const fmtPx = (p) => Number(p).toLocaleString('ko-KR', { maximumFractionDigits: 2 });

// 수기 체결 → journal_posts 제목·본문
export function buildManualPost(i, opts = {}) {
  const name = txt(i.name, 60);
  const code = i.code ? String(i.code) : '';
  const amount = tradeAmount(i.qty, i.price);
  const title = `${i.side} ${name} ${i.qty}주 @${i.price}`;
  const body = [
    `[체결] ${i.side} · ${name}${code ? ` (${code})` : ''} · ${i.qty}주 · ${fmtPx(i.price)}원 · 금액 ${fmtPx(amount)}원`,
    '[통화] KRW',
    `[증권사] ${i.broker}`,
    `[체결일] ${i.date}`,
    `[기록시각] ${opts.stamp || ''} KST`,
    '[입력] 미니앱 수기',
    `[유형] ${i.type}`,
    `[사유] ${cleanReason(i.reason)}`,
    '---',
    '[원문] (수기 입력 · 체결 문자 없음)',
  ].join('\n');
  return { title, body };
}

// 체결일 → posted_at (오늘이면 지금, 과거면 그날 15:30 KST = 장 마감)
export function postedAtFor(date, now = new Date()) {
  return date === kstToday(now) ? now.toISOString() : new Date(`${date}T15:30:00+09:00`).toISOString();
}

// 기존 본문에 유형·사유 반영 (자동 체결 기록 업데이트). [원문]·[체결] 등 다른 줄은 그대로 둔다
export function applyNote(body, type, reason) {
  const src = String(body || '');
  const cut = src.indexOf('\n---\n');
  let head = cut >= 0 ? src.slice(0, cut) : src;
  const tail = cut >= 0 ? src.slice(cut) : '';
  const r = cleanReason(reason);
  // [사유] 블록(다음 태그 줄 전까지) 교체 또는 추가
  const reRe = /^\[사유\][^\n]*(?:\n(?!\[)[^\n]*)*/m;
  if (reRe.test(head)) head = head.replace(reRe, () => `[사유] ${r}`);
  else head = `${head}\n[사유] ${r}`;
  // [유형] 줄 교체 또는 [사유] 앞에 추가
  if (/^\[유형\][^\n]*$/m.test(head)) head = head.replace(/^\[유형\][^\n]*$/m, () => `[유형] ${type}`);
  else head = head.replace(/^\[사유\]/m, () => `[유형] ${type}\n[사유]`);
  return head + tail;
}

// 수기 기록(미니앱 /wt 로 넣은 기록)만 체결 정보 수정 가능. 삼성 자동 체결(trade:)·분할 묶음은 잠금
export function isEditableManual(rec) {
  return Boolean(rec && rec.manual && String(rec.key || rec.tg_msg_id || '').startsWith('wt:') && (rec.fills || 1) === 1);
}

// 수기 기록 정정: 기존 본문에서 [체결]·[증권사]·[체결일]·[유형]·[사유] 줄만 바꾸고 나머지 줄([통화]·[기록시각]·[입력]·제어 줄·[원문])은 보존.
// 같은 행을 UPDATE 하는 용도 — 새 기록을 만들지 않는다. opts.stamp 가 있으면 [수정시각] 줄 갱신(없으면 [기록시각] 뒤에 추가)
export function applyManualEdit(body, i, opts = {}) {
  const src = String(body || '');
  const cut = src.indexOf('\n---\n');
  let head = cut >= 0 ? src.slice(0, cut) : src;
  const tail = cut >= 0 ? src.slice(cut) : '';
  const name = txt(i.name, 60);
  const code = i.code ? String(i.code) : '';
  const amount = tradeAmount(i.qty, i.price);
  const line = (tag) => new RegExp(`^\\[${tag}\\][^\\n]*$`, 'm');
  const set = (tag, val, after) => {
    const re = line(tag);
    if (re.test(head)) head = head.replace(re, () => `[${tag}] ${val}`);
    else if (after && line(after).test(head)) head = head.replace(line(after), (m) => `${m}\n[${tag}] ${val}`);
    else head = `${head}\n[${tag}] ${val}`;
  };
  set('체결', `${i.side} · ${name}${code ? ` (${code})` : ''} · ${i.qty}주 · ${fmtPx(i.price)}원 · 금액 ${fmtPx(amount)}원`);
  set('증권사', i.broker, '통화');
  set('체결일', i.date, '증권사');
  head = applyNote(head, i.type, i.reason);
  if (opts.stamp) set('수정시각', `${opts.stamp} KST`, '기록시각');
  return { title: `${i.side} ${name} ${i.qty}주 @${i.price}`, body: head + tail };
}

// 본문 읽기 (화면 표시용)
export function tagOf(body, tag) {
  // 여러 줄 값(사유 등)은 다음 태그 줄·구분선·본문 끝까지 (m 플래그의 $ 는 줄 끝이라 쓰지 않음)
  const m = String(body || '').match(new RegExp(`^\\[${tag}\\]\\s*([\\s\\S]*?)(?=\\n\\[|\\n---|(?![\\s\\S]))`, 'm'));
  return m ? m[1].trim() : '';
}
export function brokerOf(post) {
  const b = tagOf(post.body, '증권사');
  if (b) return b;
  return String(post.tg_msg_id || post.key || '').startsWith('trade:') ? '삼성' : '';
}
export function parseTradePost(p) {
  const title = String(p.title || '');
  const t = title.match(/^(?:\[모의\] )?(매수|매도) (.+?) ([\d,]+)주 @([\d,.]+)/);
  const body = String(p.body || '');
  const code = (body.match(/^\[체결\][^\n]*\((\w{1,12})\)/m) || [])[1] || '';
  const reason = tagOf(body, '사유');
  return {
    side: t ? t[1] : '', name: t ? t[2] : title, qty: t ? Number(t[3].replace(/,/g, '')) : null, price: t ? Number(t[4].replace(/,/g, '')) : null,
    code, currency: tagOf(body, '통화') || 'KRW', broker: brokerOf(p), type: tagOf(body, '유형'),
    reason: reason && !reason.includes('답장 대기') ? reason : '',
    date: tagOf(body, '체결일') || (tagOf(body, '기록시각') || '').slice(0, 10),
    mock: /^\[모의\]/.test(title) || body.includes('[구분] 모의 테스트'),
    manual: body.includes('[입력] 미니앱 수기'),
  };
}
