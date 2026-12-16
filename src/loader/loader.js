// The loader bookmark (about 1 KB once minified): short enough to paste into a bookmark on
// Android. It loads dist/bookmarklet-full.js from jsDelivr and runs it on the page.
//
// Some sites forbid scripts from other sites with a Content Security Policy (CSP). The
// bookmark's own code is exempt, but the script it loads is not. So the loader:
// 1. reuses the nonce of a script on the page, because many CSPs allow any script that
//    carries the page's nonce (for example script-src 'nonce-…' 'strict-dynamic');
// 2. creates a Trusted Types policy when the site requires one;
// 3. if the site still blocks the script, shows the .m3u8 address that the page loaded,
//    so the user can paste it into the downloader on another site.
(() => {
  if (window.__svdPanel) return window.__svdPanel.show();
  const src = 'https://cdn.jsdelivr.net/gh/loyingwai/mobile-video-downloader/dist/bookmarklet-full.js?t=' + Math.floor(Date.now() / 6e4);
  let blockedBy = '';
  const onViolation = (e) => {
    if (/jsdelivr/.test(e.blockedURI) || e.effectiveDirective === 'trusted-types') blockedBy = e.effectiveDirective;
  };
  document.addEventListener('securitypolicyviolation', onViolation, true);
  // The violation event can arrive after the error event, so wait a moment before deciding.
  const fail = () =>
    setTimeout(() => {
      document.removeEventListener('securitypolicyviolation', onViolation, true);
      if (!blockedBy) return alert('vdl: 載入不到下載器，請稍後再試。');
      const found = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /\.m3u8/i.test(n));
      if (!found.length) return alert(`vdl: 網站的 CSP（${blockedBy}）禁止載入下載器，而且這一頁未載入 .m3u8 影片。`);
      prompt(`vdl: 網站的 CSP（${blockedBy}）禁止載入下載器。請複製影片網址，在其他網站打開下載器，再貼到面板底部的方格：`, found[0]);
    }, 300);
  try {
    const s = document.createElement('script');
    const withNonce = document.querySelector('script[nonce]');
    if (withNonce && withNonce.nonce) s.nonce = withNonce.nonce;
    try {
      s.src = src;
    } catch {
      s.src = trustedTypes.createPolicy('vdl' + Date.now(), { createScriptURL: (u) => u }).createScriptURL(src);
    }
    s.onerror = fail;
    document.documentElement.appendChild(s);
  } catch {
    blockedBy = blockedBy || 'trusted-types';
    fail();
  }
})();
