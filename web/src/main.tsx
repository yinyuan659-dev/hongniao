import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './theme.css';
import { setToken } from './api';
import { captureInvite } from './invite';

// 从推荐链接（/t/?u=6 位 ID）进来的：先把推荐人记下来，再进注册流程（invite.ts）。要在页面画出来之前做
captureInvite();

// App 里用内嵌网页打开某一页（相亲画像、AI 费用）时，网址是 /#/card/me?token=xxx：
// 用 App 的登录身份，然后把 token 从网址里去掉（不留在浏览记录里）。大厅那个入口（/hall-embed）自己处理，不动它。
(() => {
  // 没登录时在 App 里打开「刷脸找回」：原生把自己的设备号放在 ?dev= 里带进来（找回成功后要挂到账号上的是原生那台设备）
  const dev = /[?&]dev=([\w.:-]{8,80})(?:&|$)/.exec(location.hash);
  if (dev) {
    try { sessionStorage.setItem('hn_native_dev', dev[1]); sessionStorage.setItem('hn_embed', '1'); } catch { /* 存不了就按浏览器处理 */ }
  }
  // App 里没登录时打开的内嵌网页（?token= 是空的）：内嵌网页里可能还留着上一次的登录身份，清掉，免得拿旧身份去请求
  if (/[?&]token=(?:&|$)/.test(location.hash) && !location.hash.startsWith('#/hall-embed')) setToken(null);
  const hit = /[?&]token=([^&#]+)/.exec(location.hash);
  if (!hit || location.hash.startsWith('#/hall-embed')) return;
  // 网址带进来的登录身份（App 内嵌网页等）：记一下，后面不拿网页自己的设备号去「进入」
  try { sessionStorage.setItem('hn_embed', '1'); } catch { /* 同上 */ }
  setToken(decodeURIComponent(hit[1]));
  const clean = location.hash.replace(/([?&])token=[^&#]+&?/, '$1').replace(/[?&]$/, '');
  history.replaceState(history.state, '', location.pathname + location.search + clean);
})();

// 全局：点空白处收起键盘（WebView 内偶尔点非交互区域不 blur）。点到输入框/按钮/链接等交互元素不处理。
document.addEventListener('click', (e) => {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active.isContentEditable)) return;
  const t = e.target as Element | null;
  if (t && t.closest('input,textarea,select,[contenteditable],button,a,label,[role="button"]')) return;
  active.blur();
});

// Keep the box being typed in above the on-screen keyboard (2026-12-14: in the iPhone App the name / ID-number boxes of the
// verification page stayed where they were, under the keyboard).
// On iOS the keyboard does not make the page shorter: it only shrinks the *visual* viewport and lays itself over the bottom of the
// page. Our pages (.hn-page) are exactly one screen high with an inner scroller, so nothing could move. Here the covered height is
// published as --hn-kb (hn.css takes it off the page height, which also brings the bottom button bar above the keyboard), and the
// focused box is scrolled into the middle of what is left. Where the host shrinks the page itself (--hn-kb stays 0) only the
// scrolling part does anything.
// Only inside the iPhone App for now: that is where it was reported and where it can be checked on a real phone. Browsers and
// the Android App are left exactly as they were.
(() => {
  const vv = window.visualViewport;
  if (!vv || !(window as any).webkit?.messageHandlers?.peiwan) return;
  let timer = 0;
  let last = -1;
  const typing = (): HTMLElement | null => {
    const el = document.activeElement;
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  };
  const reveal = () => {
    const el = typing();
    if (!el) return;
    // The system may have pushed the whole page up on its own; with the page already fitted that only hides its top
    if (vv.offsetTop > 0) window.scrollTo(0, 0);
    const r = el.getBoundingClientRect();
    if (r.bottom > vv.height - 16 || r.top < 60) el.scrollIntoView({ block: 'center' });
  };
  const later = (ms: number) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(reveal, ms);
  };
  const fit = () => {
    const covered = Math.round(window.innerHeight - vv.height);
    // Small differences are browser bars coming and going, not a keyboard
    const kb = covered > 120 && typing() ? covered : 0;
    if (kb !== last) {
      last = kb;
      document.documentElement.style.setProperty('--hn-kb', `${kb}px`);
      console.log(`[kb] keyboard covers ${kb}px (page ${window.innerHeight}, visible ${Math.round(vv.height)})`);
    }
    later(60);
  };
  vv.addEventListener('resize', fit);
  // Moving from one box to the next with the keyboard already up, or the keyboard still sliding in
  document.addEventListener('focusin', () => { fit(); later(350); });
  document.addEventListener('focusout', () => window.setTimeout(fit, 100));
})();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
