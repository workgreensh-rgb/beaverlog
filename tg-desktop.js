// PC 텔레그램(데스크톱·웹)에서 미니앱 창이 작게 열리는 문제 보완 — wt.html·wc.html 공용 (2026-12-10)
// 머리줄에 「⤢ 크게」 버튼: Telegram 전체화면(Bot API 8.0 requestFullscreen) 전환 + 글씨·폭 확대. 선택은 기기에 기억해 다음에도 크게 연다.
// 모바일에서는 아무것도 하지 않는다(기존 화면 그대로).
(function () {
  var TGW = window.Telegram && window.Telegram.WebApp;
  var DESK = { tdesktop: 1, macos: 1, weba: 1, webk: 1, unigram: 1 };
  var KEY = 'bv-miniapp-big';
  var q = new URLSearchParams(location.search);
  var forced = q.get('desk') === '1'; // 점검용
  if (!forced && !(TGW && DESK[TGW.platform])) return;
  var canFs = Boolean(TGW && TGW.requestFullscreen && TGW.isVersionAtLeast && TGW.isVersionAtLeast('8.0'));
  var root = document.documentElement;
  var css = document.createElement('style');
  css.textContent =
    'html.bv-big body{zoom:1.22}' +
    'html.bv-big .wrap,html.bv-big .bar .in{max-width:760px}' +
    'html.bv-fs body{padding-top:calc(var(--tg-safe-area-inset-top,0px) + var(--tg-content-safe-area-inset-top,0px))}' +
    '.bv-big-btn{background:transparent;border:1px solid #3a2d1f;color:#c9975a;border-radius:8px;padding:3px 9px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;margin-left:6px}';
  document.head.appendChild(css);
  var get = function () { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } };
  var put = function (v) { try { localStorage.setItem(KEY, v ? '1' : '0'); } catch (e) {} };
  var btn = null;
  function label() { if (btn) btn.textContent = root.classList.contains('bv-big') ? '⤡ 작게' : '⤢ 크게'; }
  function setBig(on) {
    root.classList.toggle('bv-big', on);
    put(on);
    if (canFs) {
      try { if (on && !TGW.isFullscreen) TGW.requestFullscreen(); else if (!on && TGW.isFullscreen) TGW.exitFullscreen(); } catch (e) {}
    }
    label();
  }
  if (TGW && TGW.onEvent) {
    TGW.onEvent('fullscreenChanged', function () { root.classList.toggle('bv-fs', Boolean(TGW.isFullscreen)); if (!TGW.isFullscreen && root.classList.contains('bv-big') && canFs) { root.classList.remove('bv-big'); put(false); label(); } });
    TGW.onEvent('fullscreenFailed', function () { canFs = false; label(); }); // 전체화면 미지원이면 글씨·폭 확대만 유지
  }
  function mount() {
    var head = document.querySelector('.head');
    if (!head || btn) return;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'bv-big-btn';
    btn.title = 'PC 텔레그램에서 크게 보기 (창 가장자리를 끌어 크기를 바꿀 수도 있습니다)';
    btn.addEventListener('click', function () { setBig(!root.classList.contains('bv-big')); });
    var sub = head.querySelector('.sub');
    var box = document.createElement('div'); box.style.cssText = 'display:flex;align-items:baseline;gap:2px';
    if (sub) { head.replaceChild(box, sub); box.appendChild(sub); } else head.appendChild(box);
    box.appendChild(btn);
    if (get()) setBig(true); else label();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
