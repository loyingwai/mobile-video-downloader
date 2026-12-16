// Asks jsDelivr to drop its cached copy of the files the loader and the lite build use,
// so the phone gets the new version within a minute of a push instead of up to 12 hours later.
// Run after git push: npm run purge
const files = ['dist/bookmarklet-full.js'];
for (const file of files) {
  const url = `https://purge.jsdelivr.net/gh/loyingwai/mobile-video-downloader/${file}`;
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  const ok = res.ok && body.status === 'finished';
  console.log(`${ok ? 'purged' : 'purge failed'}: ${file} (HTTP ${res.status}${body.status ? `, ${body.status}` : ''})`);
  if (!ok) process.exitCode = 1;
}
