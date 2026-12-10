// PC 텔레그램(데스크톱·웹)에서 미니앱을 열면 자동으로 PC용 화면으로 전환 (2026-12-10, 사용자 요청)
// - 텔레그램 미니앱 창은 앱 코드로 크기를 지정할 수 없어(키운 크기도 기억 안 함), 전체화면(Bot API 8.0 requestFullscreen)을 연 즉시 요청
// - 글씨는 원래 크기 그대로, 내용 폭 600px 가운데 정렬(사용자가 창을 끌어 키웠을 때 확인한 화면 기준)
// - 전체화면 미지원·실패 시 기존 창 그대로. 모바일은 아무것도 하지 않음
(function () {
  var TGW = window.Telegram && window.Telegram.WebApp;
  var DESK = { tdesktop: 1, macos: 1, weba: 1, webk: 1, unigram: 1 };
  var forced = new URLSearchParams(location.search).get('desk') === '1'; // 점검용
  if (!forced && !(TGW && DESK[TGW.platform])) return;
  var root = document.documentElement;
  root.classList.add('bv-desk');
  var css = document.createElement('style');
  css.textContent =
    'html.bv-desk .wrap,html.bv-desk .bar .in{max-width:600px}' +
    'html.bv-fs body{padding-top:calc(var(--tg-safe-area-inset-top,0px) + var(--tg-content-safe-area-inset-top,0px))}';
  document.head.appendChild(css);
  if (!(TGW && TGW.requestFullscreen && TGW.isVersionAtLeast && TGW.isVersionAtLeast('8.0'))) return;
  try {
    TGW.onEvent('fullscreenChanged', function () { root.classList.toggle('bv-fs', Boolean(TGW.isFullscreen)); });
    if (!TGW.isFullscreen) TGW.requestFullscreen();
    else root.classList.add('bv-fs');
  } catch (e) {}
})();
