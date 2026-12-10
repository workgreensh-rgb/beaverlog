import crypto from 'crypto';

export function tradeGroupKey(fill, test, date) {
  const identity = [date, fill.side, fill.code || fill.symbol, fill.currency, test ? 'test' : 'real'].join('|');
  return `trade-group:${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
}

export function groupKeyFromBody(body) {
  return String(body || '').match(/^\[묶음\] (trade-group:[a-f0-9]{24})$/m)?.[1] || null;
}

export function addTradeReason(body, text) {
  const reason = String(text || '').trim();
  if (!reason) return body;
  if (body.includes('[사유] (답장 대기)')) return body.replace('[사유] (답장 대기)', `[사유] ${reason}`);
  return body.replace(/\n---\n/, `\n[추가 메모] ${reason}\n---\n`);
}

export function fillFromPost(post) {
  const title = String(post.title || '');
  const match = title.match(/^(?:\[모의\] )?(매수|매도) (.+?) ([\d,]+)주 @([\d,.]+)/);
  if (!match) return null;
  return { side: match[1], symbol: match[2], qty: Number(match[3].replace(/,/g, '')), price: Number(match[4].replace(/,/g, '')) };
}

export function groupTotals(posts) {
  const fills = posts.map(fillFromPost);
  if (fills.some((f) => !f || !(f.qty > 0) || !(f.price > 0))) return null;
  const qty = fills.reduce((n, f) => n + f.qty, 0);
  const cost = fills.reduce((n, f) => n + f.qty * f.price, 0);
  return { qty, cost, price: cost / qty, count: fills.length, fills };
}

export function groupedDisplayPost(posts) {
  if (posts.length < 2) return posts[0];
  const ordered = [...posts].sort((a, b) => new Date(a.posted_at) - new Date(b.posted_at) || a.id - b.id);
  const total = groupTotals(ordered);
  if (!total) return ordered[0];
  const first = ordered[0];
  const latest = ordered.at(-1);
  const currency = first.body.match(/^\[통화\] ([A-Z]{3})$/m)?.[1] || 'KRW';
  const symbol = total.fills[0].symbol;
  const code = first.body.match(/^\[체결\][^\n]*\((\d{6})\)/m)?.[1] || null;
  const side = total.fills[0].side;
  const tag = first.title.startsWith('[모의] ') ? '[모의] ' : '';
  const price = Number(total.price.toFixed(4));
  const unit = currency === 'USD' ? '$' : currency === 'KRW' ? '원' : `${currency} `;
  const displayPrice = currency === 'KRW' ? `${price.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}원` : `${unit}${price.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  const cost = Number(total.cost.toFixed(4));
  const displayCost = currency === 'KRW' ? `${cost.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}원` : `${unit}${cost.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  const tagValue = (tag) => first.body.match(new RegExp(`^\\[${tag}\\]\\s*([\\s\\S]*?)(?=\\n\\[|\\n---|$)`, 'm'))?.[1]?.trim() || '';
  const reason = tagValue('사유') || '(답장 대기)';
  const memo = tagValue('추가 메모');
  const broker = tagValue('증권사');
  const kind = tagValue('유형');
  const detail = total.fills.map((f, i) => `${i + 1}. ${f.qty}주 @${f.price}`).join(' / ');
  const raw = ordered.map((p, i) => `${i + 1}. ${(p.body.split('\n---\n')[1] || '').replace(/^\[원문\] /, '')}`).join('\n');
  const body = `[체결] ${side} · ${symbol}${code ? ` (${code})` : ''} · ${total.qty}주 · ${displayPrice} · 금액 ${displayCost}\n[통화] ${currency}\n[기록시각] ${new Date(latest.posted_at).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16)} KST${broker ? `\n[증권사] ${broker}` : ''}\n[체결내역] ${detail}${kind ? `\n[유형] ${kind}` : ''}\n[사유] ${reason}${memo ? `\n[추가 메모] ${memo}` : ''}\n---\n[원문] ${raw}`;
  const updated = ordered.reduce((max, p) => new Date(p.updated_at) > new Date(max) ? p.updated_at : max, first.updated_at);
  return { ...first, title: `${tag}${side} ${symbol} ${total.qty}주 @${price}`, body, posted_at: latest.posted_at, updated_at: updated };
}
