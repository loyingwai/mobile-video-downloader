// Lite build: loads mux.js from jsDelivr only when a TS → MP4 conversion is needed,
// which keeps the bookmarklet at about 30 KB.
// ⚠️ If you change the mux.js version, update MUX_INTEGRITY too, or the browser will
// refuse the file. Compute it with:
//   openssl dgst -sha384 -binary node_modules/mux.js/dist/mux-mp4.min.js | openssl base64 -A

export const MUX_SOURCE = 'cdn';
export const MUX_URL = 'https://cdn.jsdelivr.net/npm/mux.js@6.3.0/dist/mux-mp4.min.js';
const MUX_INTEGRITY = 'sha384-HWBd14ceWXMJbFENKfnSQknCFRQtywEa0neivUqWv9U/eyaDGWIZLGm6Of+soql0';
const TIMEOUT_MS = 20000;

let pending = null;

export function loadTransmuxer() {
  if (window.muxjs && window.muxjs.Transmuxer) return Promise.resolve(window.muxjs.Transmuxer);
  if (pending) return pending;

  pending = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    // mux.js is a UMD bundle. On pages that use RequireJS, a global "define" exists,
    // and the bundle would register itself there instead of setting window.muxjs.
    // Hide "define" while the bundle runs.
    let savedDefine;
    let hidDefine = false;
    try {
      if (typeof window.define === 'function') {
        savedDefine = window.define;
        window.define = undefined;
        hidDefine = true;
      }
    } catch {}
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      if (hidDefine) {
        try {
          window.define = savedDefine;
        } catch {}
      }
      script.remove();
    };
    script.onload = () => {
      finish();
      if (window.muxjs && window.muxjs.Transmuxer) resolve(window.muxjs.Transmuxer);
      else reject(new Error('MP4 轉換程式載入了，但是程式內容不正確'));
    };
    // A page whose security settings (Content Security Policy) block other hosts also
    // ends up here, because the browser reports a blocked script as an error.
    script.onerror = () => {
      finish();
      reject(new Error('這個網站的安全設定或網絡問題，令工具載入不到 MP4 轉換程式'));
    };
    timer = setTimeout(() => {
      finish();
      reject(new Error('工具在 20 秒內載入不到 MP4 轉換程式'));
    }, TIMEOUT_MS);
    try {
      script.crossOrigin = 'anonymous';
      script.integrity = MUX_INTEGRITY;
      script.src = MUX_URL;
      (document.head || document.documentElement).append(script);
    } catch (err) {
      // Pages that require Trusted Types refuse a plain string as a script URL.
      finish();
      reject(new Error(`這個網站不准許載入 MP4 轉換程式（${err.message}）`));
    }
  });
  pending.catch(() => {
    pending = null;
  });
  return pending;
}
