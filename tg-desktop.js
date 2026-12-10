// PC 텔레그램(데스크톱·웹)에서만 머리줄에 「⤢ 크게」 버튼 (2026-12-10, 사용자 요청)
// - 미니앱 창 크기는 앱 코드로 지정 불가 → 버튼을 누를 때만 Telegram 전체화면(Bot API 8.0 requestFullscreen)
// - 글씨는 원래 크기, 내용 폭 600px. 자동 전체화면 없음, 상태 기억 없음(열 때마다 기본 창)
// - 전체화면 미지원이면 버튼을 숨긴다. 모바일은 아무것도 하지 않음
(function () {
  var TGW = window.Telegram && window.Telegram.WebApp;
  var DESK = { tdesktop: 1, macos: 1, weba: 1, webk: 1, unigram: 1 };
  if (!(TGW && DESK[TGW.platform])) return;
  if (!(TGW.requestFullscreen && TGW.isVersionAtLeast && TGW.isVersionAtLeast('8.0'))) return;
  var root = document.documentElement;
  var css = document.createElement('style');
  css.textContent =
    'html.bv-fs .wrap,html.bv-fs .bar .in{max-width:600px}' +
    'html.bv-fs body{padding-top:calc(var(--tg-safe-area-inset-top,0px) + var(--tg-content-safe-area-inset-top,0px))}' +
    '.bv-big-btn{background:transparent;border:1px solid #3a2d1f;color:#c9975a;border-radius:8px;padding:3px 9px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;margin-left:6px}';
  document.head.appendChild(css);
  var btn = null;
  function sync() {
    var on = Boolean(TGW.isFullscreen);
    root.classList.toggle('bv-fs', on);
    if (btn) btn.textContent = on ? '⤡ 작게' : '⤢ 크게';
  }
  try {
    TGW.onEvent('fullscreenChanged', sync);
    TGW.onEvent('fullscreenFailed', function () { if (btn) btn.style.display = 'none'; });
  } catch (e) {}
  function mount() {
    var head = document.querySelector('.head');
    if (!head || btn) return;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'bv-big-btn';
    btn.addEventListener('click', function () {
      try { if (TGW.isFullscreen) TGW.exitFullscreen(); else TGW.requestFullscreen(); } catch (e) {}
    });
    var sub = head.querySelector('.sub');
    var box = document.createElement('div'); box.style.cssText = 'display:flex;align-items:baseline;gap:2px';
    if (sub) { head.replaceChild(box, sub); box.appendChild(sub); } else head.appendChild(box);
    box.appendChild(btn);
    sync();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
