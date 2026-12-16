// The loader bookmark (about 2 KB once minified): short enough to paste into a bookmark on
// Android. It runs the newest dist/bookmarklet-full.js, so the bookmark never needs to change
// when the downloader is updated:
// 1. It asks the GitHub API (JSON-P, cached for at most 60 seconds) for the newest commit on
//    the default branch.
// 2. It loads dist/bookmarklet-full.js of that commit from jsDelivr. A commit URL never
//    changes, so jsDelivr cannot serve an old copy. (jsDelivr ignores ?query values and
//    keeps a branch URL for up to 12 hours, so a branch URL is only the fallback.)
//
// Some sites forbid scripts from other sites with a Content Security Policy (CSP). The
// bookmark's own code is exempt, but the scripts it adds are not. So the loader:
// - reuses the nonce of a script on the page, because many CSPs allow any script that
//   carries the page's nonce (for example script-src 'nonce-…' 'strict-dynamic');
// - creates a Trusted Types policy when the site requires one;
// - if the site still blocks the scripts, shows the .m3u8 address that the page loaded,
//   so the user can paste it into the downloader on another site.
(() => {
  if (window.__svdPanel) return window.__svdPanel.show();
  const REPO = 'loyingwai/mobile-video-downloader';
  const FILE = '/dist/bookmarklet-full.js';
  let blockedBy = '';
  const onViolation = (e) => {
    if (/jsdelivr|github/.test(e.blockedURI) || e.effectiveDirective === 'trusted-types') blockedBy = e.effectiveDirective;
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

  const withNonce = document.querySelector('script[nonce]');
  let policy;
  let asked = false; // true once the downloader script itself has been requested
  const add = (url, onError) => {
    try {
      const s = document.createElement('script');
      if (withNonce && withNonce.nonce) s.nonce = withNonce.nonce;
      try {
        s.src = url;
      } catch {
        policy = policy || trustedTypes.createPolicy('vdl' + Date.now(), { createScriptURL: (u) => u });
        s.src = policy.createScriptURL(url);
      }
      s.onerror = onError;
      document.documentElement.appendChild(s);
    } catch {
      // Trusted Types refused even a policy: no script can be added, so stop here.
      asked = true;
      blockedBy = blockedBy || 'trusted-types';
      fail();
    }
  };

  const fromBranch = () => {
    if (asked) return;
    asked = true;
    add(`https://cdn.jsdelivr.net/gh/${REPO}${FILE}`, fail);
  };
  window.__vdlCommit = (reply) => {
    delete window.__vdlCommit;
    if (asked) return;
    const sha = reply && reply.data && reply.data.sha;
    if (!/^[0-9a-f]{40}$/.test(sha || '')) return fromBranch();
    asked = true;
    add(`https://cdn.jsdelivr.net/gh/${REPO}@${sha}${FILE}`, () => {
      asked = false;
      fromBranch();
    });
  };
  add(`https://api.github.com/repos/${REPO}/commits/HEAD?callback=__vdlCommit`, fromBranch);
  setTimeout(fromBranch, 5000); // the GitHub API did not answer in time
})();
