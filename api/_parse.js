// 체결 문자 해석기 v2 (국내·해외 공용)
// 원칙: 문자에 없는 값은 만들지 않는다. 못 찾으면 null.

const num = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));

// 걸러낼 문자: 인증·보안, 미체결·거부·취소
const SECURITY_RE = /인증번호|인증 번호|OTP|비밀번호|보안코드|로그인|본인확인|타기기|접속\s*알림/;
const NOT_FILL_RE = /미체결|체결\s*취소|주문\s*거부|거부|취소\s*확인|취소체결|정정\s*확인/;

const NOT_TICKER = new Set(['USD', 'KRW', 'JPY', 'HKD', 'CNY', 'CNH', 'HK', 'TSE', 'HKEX', 'SSE', 'SZSE', 'KRX', 'NYSE', 'NASDAQ', 'AMEX', 'ARCA', 'SMS', 'LMS', 'MTS', 'HTS',
  'NXT', 'ETF', 'ETN', 'ADR', 'POP', 'WEB', 'KST', 'EST', 'AM', 'PM', 'KODEX', 'TIGER', 'ACE', 'SOL', 'RISE',
  'KOSEF', 'HANARO', 'ARIRANG', 'PLUS', 'KIWOOM', 'TIMEFOLIO', 'WON', 'OTP', 'MPOP']);

// 종목명 후보에서 지울 말
const STOP_WORDS = ['모의테스트', '모의 테스트', '[모의]', '삼성증권', '[Web발신]', 'Web발신', '국내주식', '해외주식', '해외', '주식', '매수체결', '매도체결',
  '매수', '매도', '체결안내', '체결', '안내', '통보', '알림', '고객님', '고객', '계좌', '종목명', '종목',
  '현금', '신용', '정규장', '시간외', '장전', '장후', 'NXT', 'KRX', '대체거래소', '정상', '완료', '전량', '일부', '부분'];

function cleanName(s) {
  let t = ' ' + s + ' ';
  t = t.replace(/\[[^\]]*증권[^\]]*\]/g, ' ');
  t = t.replace(/\d{2,}[-*]\S*/g, ' ');            // 계좌번호(마스킹 포함)
  t = t.replace(/\*+\S*/g, ' ');
  t = t.replace(/\d{1,4}[./-]\d{1,2}([./-]\d{1,2})?/g, ' '); // 날짜
  t = t.replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');   // 시각
  t = t.replace(/\(\d{6}\)|\bA?\d{6}\b/g, ' ');    // 종목코드
  for (const w of STOP_WORDS) t = t.split(w).join(' ');
  t = t.replace(/[\[\]:：,|·•\/]/g, ' ').replace(/\s+/g, ' ').trim();
  return t;
}

// 국내 상장 ETF·ETN 운용사 브랜드 (이름에 '미국'·'일본' 등이 있어도 원화 거래)
export const KR_FUND_RE = /(?:^|[\s\[\]:：,|·])(?:KODEX|TIGER|ACE|SOL|RISE|PLUS|KIWOOM|HANARO|KOSEF|ARIRANG|TIMEFOLIO|KBSTAR|KINDEX|TREX|FOCUS|BNK|UNICORN|마이티|에셋플러스|파워|히어로즈|WOORI|DAISHIN343|1Q|TRUSTON)(?=[\s가-힣A-Z0-9&(]|$)/;

// 금액에 붙은 통화 표시 (종목명 속 국가어보다 강한 근거)
function strongCurrency(t) {
  if (/HKD|HK\$|\d\s*홍콩\s*달러/i.test(t)) return 'HKD';
  if (/JPY|¥|￥|円|\d\s*엔(?![가-힣])/i.test(t)) return 'JPY';
  if (/CNY|CNH|\d\s*위안/i.test(t)) return 'CNY';
  if (/USD|\$|\d\s*달러/i.test(t)) return 'USD';
  if (/\d\s*원(?![가-힣])/.test(t)) return 'KRW';
  return null;
}

// 통화 판별 (표시가 없으면 원화)
//   1) 금액에 붙은 통화 표시  2) 국내 ETF 브랜드·6자리 종목코드 → 원화  3) 국가·거래소 이름
export function detectCurrency(t) {
  const strong = strongCurrency(t);
  if (strong) return strong;
  if (KR_FUND_RE.test(t) || /\(A?\d{6}\)|\bA\d{6}\b/.test(t)) return 'KRW';
  return detectCurrencyLegacy(t);
}

// 이전 판별 규칙 (국가어만으로 판단). 과거 기록과 비교할 때만 쓴다
export function detectCurrencyLegacy(t) {
  if (/HKD|HK\$|홍콩\s*달러|홍콩|HKEX/i.test(t)) return 'HKD';
  if (/JPY|¥|￥|円|\d\s*엔(?![가-힣])|엔화|일본|도쿄|TSE/i.test(t)) return 'JPY';
  if (/CNY|CNH|위안|중국\s*A|상해|상하이|심천|선전|SSE|SZSE/i.test(t)) return 'CNY';
  if (/USD|\$|달러|미국|NASDAQ|NYSE|AMEX/i.test(t)) return 'USD';
  return 'KRW';
}

export function parseFill(raw) {
  const t = String(raw || '').replace(/\r/g, '');
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);

  if (SECURITY_RE.test(t)) return { kind: 'security', ok: false };
  if (NOT_FILL_RE.test(t)) return { kind: 'not_fill', ok: false };

  // 매수/매도: 먼저 나온 쪽
  const sm = t.match(/매수|매도|\bBUY\b|\bSELL\b/i);
  const side = sm ? (/매도|SELL/i.test(sm[0]) ? '매도' : '매수') : null;

  // 통화: 문자에 적힌 표시로만 판단. 홍콩달러는 '달러'를 포함하므로 USD보다 먼저 본다.
  const currency = detectCurrency(t);
  const isUS = currency === 'USD';

  // 수량
  const qtyM = t.match(/(?:체결)?수량\s*[:：]?\s*([\d,]+)/) || t.match(/([\d,]+)\s*주(?![가-힣])/);
  const qty = qtyM ? num(qtyM[1]) : null;

  // 체결가: 라벨 우선 → $ → "N주 X원" → "@X"
  const priceM =
    t.match(/(?:체결가|체결단가|단가|평균가|가격)\s*[:：]?\s*\$?\s*([\d,]+(?:\.\d+)?)/) ||
    t.match(/(?:HK\$|\$|¥|￥)\s*([\d,]+(?:\.\d+)?)/) ||
    t.match(/([\d,]+(?:\.\d+)?)\s*(?:USD|HKD|JPY|CNY|CNH|홍콩\s*달러|달러|엔(?![가-힣])|円|위안)/i) ||
    t.match(/(?:USD|HKD|JPY|CNY|CNH)\s*([\d,]+(?:\.\d+)?)/i) ||
    t.match(/[\d,]+\s*주\s*[@x×]?\s*([\d,]+(?:\.\d+)?)\s*원/) ||
    t.match(/@\s*([\d,]+(?:\.\d+)?)/);
  const price = priceM ? num(priceM[1]) : null;

  // 체결금액 (있을 때만)
  const amtM = t.match(/(?:체결금액|약정금액|금액)\s*[:：]?\s*([\d,]+(?:\.\d+)?)/);
  const amount = amtM ? num(amtM[1]) : null;

  // 종목
  let symbol = null;
  const codeM = t.match(/\(?A?(\d{6})\)?/);
  const code = codeM && /\(A?\d{6}\)|A\d{6}|종목코드/.test(t) ? codeM[1] : null;

  if (isUS) {
    // 'S&P'의 S처럼 기호·한글에 붙은 대문자는 티커로 보지 않는다
    const tickers = (t.match(/(?<![&\w가-힣])[A-Z]{1,5}(?:\.[A-Z])?(?![&\w가-힣])/g) || []).filter((w) => !NOT_TICKER.has(w));
    if (tickers.length) symbol = tickers[0];
  }
  if (!symbol) {
    const lab = t.match(/종목명?\s*[:：]\s*([^\n,]+)/);
    if (lab) symbol = cleanName(lab[1]) || null;
  }
  if (!symbol && qtyM) {
    // 수량 바로 앞 → 없으면 그 앞 줄들
    const idx = t.indexOf(qtyM[0]);
    const before = t.slice(0, idx);
    const lineBefore = before.split('\n').pop();
    symbol = cleanName(lineBefore.replace(/(?:체결)?수량\s*[:：]?\s*$/, '')) || null;
    if (!symbol) {
      const prev = before.split('\n').slice(0, -1).reverse();
      for (const l of prev) { const c = cleanName(l); if (c && !/^[\d,.\s원주]+$/.test(c)) { symbol = c; break; } }
    }
  }
  if (!symbol) {
    for (const l of lines) { const c = cleanName(l); if (c && !/[\d,.]+\s*(주|원)/.test(c) && !/^[\d,.\s]+$/.test(c)) { symbol = c; break; } }
  }
  if (symbol) symbol = symbol.replace(/\s*(?:[\d,]+\s*주|[\d,]+\s*원).*$/, '').trim().slice(0, 30) || null;

  return {
    kind: 'fill',
    side, symbol, code, qty, price, amount,
    currency,
    ok: Boolean(side && symbol && qty && price),
  };
}
