# beaverlog

비버의 저장소 (beaverlog-gamma.vercel.app)

## 체결 알림 → 매매일지
- 아이폰 단축어: '체결' 포함 문자 수신 시 `POST /api/trade` (JSON: key, text)
- `api/trade.js`: 해석(`api/_parse.js`) → 매매일지 비공개 저장 → 텔레그램 알림
- 텔레그램 알림에 답장하면 `api/webhook.js`가 [사유] 기록
- 필요한 환경변수: TRADE_KEY, OWNER_CHAT_ID, TG_TOKEN, DATABASE_URL

## 매니저 커뮤니케이션 MVP (미배포)

기존 `POST /api/draft`에 `manager_weight`, `manager_stock`, `manager_price` 종류를 추가했습니다. `x-manager-draft-key` 헤더가 `MANAGER_DRAFT_KEY` 환경변수와 일치해야 접수합니다. 본문은 `{ "kind": "manager_stock", "source": "user" | "ai", "dataClassification": "public", "data": { ... } }` 형태입니다. 공개적으로 확인됐고 외부 저장이 허용된 자료임을 확인한 입력만 접수합니다. 접수 시 기존 초안 메시지로 주인에게만 보내며, 답장 수정과 [발행]/[폐기] 버튼을 그대로 사용합니다. [발행]을 누르면 최종본을 주인 DM으로 보내고 기존 비버로그 `콜` 카테고리에 비공개로 저장합니다. 매니저 수신자에게 자동 전달하는 기능은 없습니다.

주인이 텔레그램 봇 DM에 `#비중콜초안 업종명`, `#종목콜초안 종목명`, `#주가콜초안 종목명` 중 하나를 보내면 작성 틀이 초안으로 돌아옵니다. 그 메시지에 완성한 전문을 답장하고 [발행]을 누릅니다. `[작성 필요]`가 남아 있으면 발행을 막습니다. 이 수동 경로는 기존 봇의 소유자 확인을 이용하며 새 API 키가 필요하지 않습니다.

필수 데이터:

- 비중콜 `sector`, `opinion`(OW/N/UW), `strength`(1~5), `weeklyChange`, `catalyst`, `stocks` 배열. 각 종목은 `rank`, `name`, `opinion`, `strength`, `weight`, `rationale`, `weeklyChange`, `catalyst`.
- 종목콜 `name`, `whyNow`, `verifiedNumbers` 배열, `differentiation`, `catalyst`, `risk`. 각 수치는 `metric`, `value`, `asOf`, `source`, `verified: true`가 필요합니다. `source`가 `ai`이면 AI 제안으로 표시됩니다. 입력자가 사실 확인을 마친 수치만 넣어야 합니다.
- 주가콜 `name`, `asOf`, `marketSource`, `dataAuthorized: true`, `intradayAvailable: true`, `changePct`, `sectorChangePct`, `volume`, `sameTimeAverageVolume`, `confirmedFacts`, `inferredCause`, `response`. 절댓값 등락률 5%, 업종 대비 3%p, 동시간 평균 거래량 2배 중 하나를 충족해야 접수됩니다. 데이터 권한이나 장중 제공 여부가 확인되지 않으면 후보를 만들지 않습니다.

비중콜에서 `automatic: true`를 보내면 금요일 15:30 KST 이후에만 접수합니다. 예약 실행, 시세 수집, AI 제안 생성은 연결되지 않았습니다. 실제 환경의 데이터 권한과 예약 작업 접근을 확인한 뒤 연결해야 합니다. 시험 중에는 실제 기업 자료나 회사 기밀을 보내지 말고 합성 데이터와 로컬 테스트만 사용하세요. 배포와 외부 전송은 별도 승인 대상입니다.

## 비중콜 Telegram Mini App (C안, 2026-12-08 · 미배포 브랜치 wc-miniapp)
- 진입: 봇 DM `/start` 또는 `/wc` → 📊 비중콜 작성 열기 (Telegram 내부 `wc.html`, 주인만)
- API: 새 함수 없이 `api/draft.js`의 `?wc=state|preview|approve` (`api/_wc.js`). 공통 로직 `wc-core.js`(브라우저·서버 공용)
- 인증: Telegram initData 서명 검증(TG_TOKEN, 조회 24시간·승인 6시간) + OWNER_CHAT_ID 일치. 사이트 콜 탭 조회는 VIEW_KEY. 승인은 미니앱에서만
- 승인: 서버가 문구를 다시 만들어 `weight_calls`에 저장(uid 중복 방지) → 본인 DM → 비버로그 콜(비공개, `wc:<id>`). 매니저 전송 미연결
- 성과: 콜 탭(로그인 시) 비중콜 패널. 가격은 `ATLAS_PIN` 환경변수가 있을 때 ATLAS 수급 API 일봉(시가·종가)·KOSPI 종가 사용, 없으면 미산출
- 계산(권장 단순안, 사용자 확정 전): 승인 후 첫 거래일 시가 유효, 다음 콜까지 수량 고정, 커버리지 BM은 같은 날 동일가중 재설정, 가격수익률·배당/비용 미반영, 누락 가격 보간 없음

## 실전 매매일지 Mini App (/wt, 2026-12-10)
- 진입: 봇 DM `/wt` → 📒 매매일지 기록 열기 (`wt.html`, 주인만). 삼성증권 체결 알림에도 「📒 유형·이유 작성」 버튼(`wt.html?k=<기록 키>`)
- API: 새 함수 없이 `api/draft.js`의 `?wt=state|search|note|add|edit` (`api/_wt.js`). 공통 로직 `wt-core.js`
- 삼성 자동 체결: 기존 `trade.js` 저장 그대로, 미니앱은 같은 기록(묶음이면 첫 기록)에 `[유형]`·`[사유]`만 갱신. 새 행 없음
- 수기(교보 기본): `journal_posts` 매매일지(비공개)에 `wt:<uid>` 키로 1건. 같은 uid 재전송은 기존 결과. 증권사 「삼성」으로 넣으면 같은 날·방향·종목·수량·단가 자동 기록에 반영
- 본문 줄: `[증권사]` `[체결일]` `[입력] 미니앱 수기` `[유형]` 추가. 체결일이 과거면 posted_at = 그날 15:30 KST
- 수기 기록 정정(2026-12-10): 최근 기록에서 수기 기록(`wt:` 키)을 열면 종목명·수량·단가·체결일·증권사를 수정(`?wt=edit`, 같은 행 UPDATE, 새 행 없음). 제목·`[체결]` 금액 재계산, `[수정시각]` 추가, 체결일 바뀌면 posted_at 재설정, 나머지 줄 보존. 매수·매도는 수정 대상 아님. 삼성 자동 체결·분할 묶음은 체결 정보 잠금(유형·이유만)
- 성과: 미니앱 홈에 통합·증권사별 실현 성과(기존 `_perf.js` 재사용, 비공개). 공개 수익률 API는 기존 규칙 그대로(수기 기록 포함, 증권사 미노출)

## @beaverlog 채널 선택적 자동 발행 (2026-12-20 · 미배포)
- 켜기/끄기: Vercel 환경변수 `TG_CHANNEL_ID`(예: `@beaverlog`). 없으면 기존 동작과 동일. 끌 때는 값을 지우고 재배포
- 대상: `#생각` `#스터디` `#시장리뷰` `#시황`을 직접 쓴 공개 글. 태그 없는 글, `#비공개`, 매매·콜·AI, `#뉴스`·`#모닝브리프`, 초안 발행분, 다른 사람 글 전달은 제외
- 코드: `api/_channel.js`(새 서버 함수 아님). `webhook.js`·`write.js`가 저장 성공 후 호출. 새 테이블 `channel_posts`만 추가하고 기존 테이블 구조는 그대로
- 소급 금지: 기능을 켠 뒤 저장된 글만 행이 생기며, 행이 없는 글은 수정해도 게시하지 않음
- 수정·삭제: 봇 DM 수정과 사이트 수정·삭제를 반영. 비공개 전환·태그 제거는 채널 글 삭제. 텔레그램 DM에서 글을 지운 것은 봇이 알 수 없어 연동 불가
- 실패: 확정 실패는 글 수정 시 재게시. 결과 불명(시간 초과)은 재전송하지 않고 주인 DM으로 알림
- 점검: 봇 DM `/channel_check` (채널에 글을 올리지 않음)
- 테스트: `npm i --no-save @electric-sql/pglite && npm test`
